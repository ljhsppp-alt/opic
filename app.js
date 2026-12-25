'use strict';
const RATE = 16000, TICKS = 1e7;
const $view = document.getElementById('view');
const store = {
  get(k, d) { try { const v = localStorage.getItem('opic.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('opic.' + k, JSON.stringify(v)); } catch (e) {} }
};
const state = {
  tab: 'topics', key: store.get('key', ''), region: store.get('region', 'koreacentral'),
  topic: store.get('topic', null), index: store.get('index', 0), answers: store.get('answers', []),
  showSample: true, showKo: false, showQ: false, job: null, follow: {}
};
const topic = () => TOPICS.find(t => t.name === state.topic);
let msgTimer;
function toast(text, ms = 4000) {
  const m = document.getElementById('msg');
  m.textContent = text; m.style.display = 'block';
  clearTimeout(msgTimer);
  if (ms) msgTimer = setTimeout(() => m.style.display = 'none', ms);
}
const hideToast = () => { document.getElementById('msg').style.display = 'none'; };
function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children.filter(c => c !== null && c !== undefined && c !== false));
  return e;
}
const btn = (text, onclick, cls = '', disabled = false) => el('button', { textContent: text, onclick, className: cls, disabled });

/* ---------- 소리 ---------- */
let ctx;
function audio() {                       // 반드시 버튼을 누른 순간에 먼저 호출 (아이폰)
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state !== 'running') ctx.resume();
  return ctx;
}
function speechConfig() {
  if (!state.key) throw new Error('설정에서 Azure 키를 먼저 입력해 주세요.');
  const c = SpeechSDK.SpeechConfig.fromSubscription(state.key, state.region);
  c.speechRecognitionLanguage = 'en-US';
  c.speechSynthesisVoiceName = 'en-US-JennyNeural';
  c.setProfanity(SpeechSDK.ProfanityOption.Raw);
  return c;
}
const voiceCache = new Map();
let playing;
async function speak(text) {
  try {
    const a = audio();
    let data = voiceCache.get(text);
    if (!data) {
      const synth = new SpeechSDK.SpeechSynthesizer(speechConfig(), null);
      data = await new Promise((ok, fail) => synth.speakTextAsync(text, r => {
        synth.close();
        if (r.reason === SpeechSDK.ResultReason.SynthesizingAudioCompleted) ok(r.audioData);
        else fail(new Error('음성 오류. Azure 키와 지역을 확인해 주세요.\n' + (r.errorDetails || '')));
      }, e => { synth.close(); fail(new Error('음성 오류. 인터넷, 키, 지역을 확인해 주세요.\n' + e)); }));
      voiceCache.set(text, data);
    }
    const buffer = await a.decodeAudioData(data.slice(0));
    if (playing) try { playing.stop(); } catch (e) {}
    playing = a.createBufferSource();
    playing.buffer = buffer; playing.connect(a.destination); playing.start();
  } catch (e) { toast(e.message, 7000); }
}

/* ---------- 마이크: 16kHz로 바꿔 Azure에 보낸다 ---------- */
function downsample(input, from) {
  const step = from / RATE, out = new Int16Array(Math.floor(input.length / step));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * step), b = Math.min(input.length, Math.floor((i + 1) * step));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = Math.max(-1, Math.min(1, sum / Math.max(1, b - a))) * 32767;
  }
  return out;
}
async function openMic(onData) {
  const a = audio();
  if (!navigator.mediaDevices) throw new Error('https 주소로 열어야 마이크를 쓸 수 있어요.');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch (e) { throw new Error('마이크를 쓸 수 없어요. 브라우저의 마이크 권한을 허용해 주세요.'); }
  const source = a.createMediaStreamSource(stream), proc = a.createScriptProcessor(4096, 1, 1);
  proc.onaudioprocess = e => onData(downsample(e.inputBuffer.getChannelData(0), a.sampleRate).buffer);
  source.connect(proc); proc.connect(a.destination);
  return () => { proc.onaudioprocess = null; source.disconnect(); proc.disconnect(); stream.getTracks().forEach(t => t.stop()); };
}
function makeRecognizer(reference) {
  const config = speechConfig();
  if (reference) config.setProperty(SpeechSDK.PropertyId.Speech_SegmentationSilenceTimeoutMs, '2000');
  const push = SpeechSDK.AudioInputStream.createPushStream(SpeechSDK.AudioStreamFormat.getWaveFormatPCM(RATE, 16, 1));
  const rec = new SpeechSDK.SpeechRecognizer(config, SpeechSDK.AudioConfig.fromStreamInput(push));
  const pa = new SpeechSDK.PronunciationAssessmentConfig(reference,
    SpeechSDK.PronunciationAssessmentGradingSystem.HundredMark,
    SpeechSDK.PronunciationAssessmentGranularity.Phoneme, !!reference);
  if (!reference) pa.enableProsodyAssessment = true;
  pa.applyTo(rec);
  return { rec, push };
}
const resultJson = r => JSON.parse(r.properties.getProperty(SpeechSDK.PropertyId.SpeechServiceResponse_JsonResult));
const cancelText = d => '인식 오류. 인터넷, Azure 키와 지역을 확인해 주세요.\n' + (d || '');

/* ---------- 따라 읽기 (문장 하나) ---------- */
async function follow(id, sentence) {
  if (state.job) return;
  const job = state.job = { type: 'follow', id };
  let closeMic, parts, timer;
  const finish = (result, error) => {
    if (state.job !== job) return;
    clearTimeout(timer);
    if (closeMic) closeMic();
    if (parts) parts.rec.close();
    state.job = null;
    if (error) toast(error, 7000);
    if (result) state.follow[id] = result;
    render();
  };
  job.stop = () => {
    if (job.stopping) return;
    job.stopping = true;
    if (closeMic) closeMic();
    closeMic = null;
    parts.push.close();
    timer = setTimeout(() => finish(null, '응답이 늦어요. 다시 해 주세요.'), 15000);
    render();
  };
  try {
    audio();
    parts = makeRecognizer(sentence);
    closeMic = await openMic(d => parts.push.write(d));
    render();
    parts.rec.recognizeOnceAsync(r => {
      if (r.reason === SpeechSDK.ResultReason.RecognizedSpeech) finish(readFollow(resultJson(r)));
      else if (r.reason === SpeechSDK.ResultReason.Canceled)
        finish(null, cancelText(SpeechSDK.CancellationDetails.fromResult(r).errorDetails));
      else finish(null, '말소리를 못 들었어요. 다시 해 주세요.');
    }, e => finish(null, cancelText(e)));
  } catch (e) { finish(null, e.message); }
}
function readFollow(json) {
  const best = json.NBest[0];
  const words = (best.Words || []).map(w => {
    const p = w.PronunciationAssessment || w;
    const skipped = p.ErrorType === 'Omission';
    return { word: w.Word, skipped, extra: p.ErrorType === 'Insertion', ok: !skipped && p.AccuracyScore >= 70 };
  }).filter(w => !w.extra);
  return { words, good: words.filter(w => w.ok).length };
}

/* ---------- 답변 녹음 ---------- */
async function record() {
  if (state.job) return;
  const job = state.job = { type: 'answer', segments: [], started: Date.now() };
  let closeMic, parts, timer, tick, done = false;
  const finish = error => {
    if (done) return;
    done = true;
    clearTimeout(timer); clearInterval(tick);
    if (closeMic) closeMic();
    closeMic = null;
    if (parts) parts.rec.stopContinuousRecognitionAsync(() => parts.rec.close(), () => parts.rec.close());
    state.job = null;
    hideToast();
    const summary = summarize(job.segments);
    if (error && !summary.word_count) toast(error, 8000);
    else if (!summary.word_count) toast('말소리가 인식되지 않았어요. 다시 녹음해 주세요.');
    else {
      const q = topic().q[state.index];
      state.answers = state.answers.filter(a => a.number !== state.index + 1);
      state.answers.push({ number: state.index + 1, type: q.type, question: q.question, speech: summary });
      state.answers.sort((a, b) => a.number - b.number);
      store.set('answers', state.answers);
      if (error) toast('중간에 연결이 끊겨 일부만 저장했어요.', 6000);
    }
    render();
  };
  job.stop = () => {
    if (job.stopping) return;
    job.stopping = true;
    if (closeMic) closeMic();
    closeMic = null;
    clearInterval(tick);
    parts.push.close();
    toast('인식을 마무리하는 중…', 0);
    timer = setTimeout(() => finish('응답이 늦어요.'), 30000);
    render();
  };
  try {
    audio();
    parts = makeRecognizer('');
    parts.rec.recognized = (s, e) => {
      if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) job.segments.push(resultJson(e.result));
    };
    parts.rec.canceled = (s, e) => finish(e.reason === SpeechSDK.CancellationReason.Error ? cancelText(e.errorDetails) : '');
    parts.rec.sessionStopped = () => finish('');
    closeMic = await openMic(d => parts.push.write(d));
    parts.rec.startContinuousRecognitionAsync(() => {}, e => finish(cancelText(e)));
    tick = setInterval(() => {
      const t = document.getElementById('timer');
      if (t) t.textContent = `녹음 중 ${Math.round((Date.now() - job.started) / 1000)}초`;
    }, 500);
    render();
  } catch (e) { finish(e.message); }
}
function summarize(segments) {
  const texts = [], times = [], weak = [], sums = {};
  for (const seg of segments) {
    const best = seg.NBest[0], words = best.Words || [];
    texts.push(best.Display || '');
    const scores = best.PronunciationAssessment || best;
    for (const key of ['AccuracyScore', 'FluencyScore', 'ProsodyScore']) {
      if (key in scores && words.length) {
        sums[key] = sums[key] || [0, 0];
        sums[key][0] += scores[key] * words.length; sums[key][1] += words.length;
      }
    }
    for (const w of words) {
      const start = (w.Offset || 0) / TICKS;
      times.push([start, start + (w.Duration || 0) / TICKS]);
      const score = (w.PronunciationAssessment || w).AccuracyScore;
      if (score < 70) weak.push({ word: w.Word, score: Math.round(score) });
    }
  }
  times.sort((a, b) => a[0] - b[0]);
  const span = times.length ? times[times.length - 1][1] - times[0][0] : 0;
  const avg = k => sums[k] ? Math.round(sums[k][0] / sums[k][1]) : null;
  return {
    transcript: texts.filter(Boolean).join(' '), word_count: times.length, seconds: Math.round(span),
    long_pauses: times.slice(1).filter((t, i) => t[0] - times[i][1] >= 1).length,
    weak_words: weak.sort((a, b) => a.score - b.score).slice(0, 12),
    accuracy: avg('AccuracyScore'), fluency: avg('FluencyScore'), prosody: avg('ProsodyScore')
  };
}
function gradingText() {
  const lines = [
    '너는 엄격하지만 격려하는 OPIc 말하기 연습 채점자야. 내 목표는 IM2이고 영어 초보야.',
    'ACTFL 말하기 기준(과제 수행, 내용, 문장 형태, 정확성)을 참고해 실제 수행대로 판정해. 목표에 맞춰 등급을 올리지 마.',
    '등급(NL, NM, NH, IL, IM1, IM2, IM3, IH, AL)은 답변 전체를 보고 하나만 정해. 문제별 평균을 내지 마.',
    '아래 글은 음성 인식 결과라 인식 오류가 있을 수 있어. 발음 조언은 점수와 약한 단어만 근거로 해.',
    '답은 한국어로 짧게: 1) 추정 등급과 이유 2) IM2를 위해 할 일 2가지 3) 문제별로 고친 문장(영어)과 쉬운 설명.', ''];
  for (const a of state.answers) {
    const s = a.speech;
    lines.push(`[문제 ${a.number} · ${a.type}] ${a.question}`,
      `내 답변: ${s.transcript}`,
      `단어 ${s.word_count}개, ${s.seconds}초, 1초 이상 멈춤 ${s.long_pauses}번, 발음 ${s.accuracy ?? '-'}, 유창성 ${s.fluency ?? '-'}, 억양 ${s.prosody ?? '-'}`,
      `약한 단어: ${s.weak_words.map(w => `${w.word}(${w.score})`).join(', ') || '없음'}`, '');
  }
  return lines.join('\n');
}

/* ---------- 화면 ---------- */
function openTopic(name) {
  if (state.job) return;
  if (name !== state.topic) { state.answers = []; store.set('answers', []); state.follow = {}; }
  state.topic = name; state.index = 0; state.showQ = state.showKo = false;
  store.set('topic', name); store.set('index', 0);
  go('practice');
}
function go(tab) {
  if (state.job) { toast('녹음을 먼저 끝내 주세요.'); return; }
  state.tab = tab; render(); window.scrollTo(0, 0);
}
function move(i) {
  state.index = i; state.showQ = state.showKo = false; store.set('index', i);
  render(); window.scrollTo(0, 0);
}
const views = {
  topics() {
    $view.append(el('p', { className: 'muted', textContent: '주제를 누르면 바로 연습합니다.' }),
      btn('아무 주제나 (돌발 연습)', () => openTopic(TOPICS[Math.floor(Math.random() * TOPICS.length)].name), 'primary big'));
    for (const [group, title] of [['survey', '서베이 주제'], ['surprise', '돌발 주제'], ['roleplay', '롤플레이']]) {
      const grid = el('div', { className: 'grid' });
      for (const t of TOPICS.filter(t => t.group === group)) grid.append(btn(t.name, () => openTopic(t.name)));
      $view.append(el('h2', { textContent: title }), grid);
    }
  },
  practice() {
    const t = topic();
    if (!t) { $view.append(el('p', { textContent: '먼저 주제를 골라 주세요.' }), btn('주제 고르기', () => go('topics'), 'primary big')); return; }
    const q = t.q[state.index], job = state.job, busy = !!job;
    const answer = state.answers.find(a => a.number === state.index + 1);
    const card = el('div', { className: 'card' },
      el('div', { className: 'muted', textContent: `${t.name} · ${state.index + 1}/${t.q.length} · ${q.type}` }),
      el('div', { className: 'row' },
        btn('🔊 질문 듣기', () => speak(q.question), 'primary', busy),
        btn('영어 질문', () => { state.showQ = !state.showQ; render(); }, '', busy),
        btn('한글 뜻', () => { state.showKo = !state.showKo; render(); }, '', busy)),
      state.showQ && el('p', { className: 'en', textContent: q.question }),
      state.showKo && el('p', { textContent: q.ko }));
    $view.append(card);

    const rec = el('div', { className: 'card' });
    if (job && job.type === 'answer') {
      rec.append(el('p', { id: 'timer', textContent: '녹음 중' }), btn('■ 녹음 끝내기', () => job.stop(), 'rec big', !!job.stopping));
    } else {
      rec.append(btn(answer ? '🎤 다시 녹음' : '🎤 내 답변 녹음', record, 'primary big', busy));
    }
    if (answer) {
      const s = answer.speech;
      rec.append(el('p', { textContent: s.transcript }),
        el('p', { className: 'muted', textContent: `단어 ${s.word_count} · ${s.seconds}초 · 긴 멈춤 ${s.long_pauses}번` }));
    }
    const nav = el('div', { className: 'row' });
    if (state.index > 0) nav.append(btn('← 이전', () => move(state.index - 1), '', busy));
    if (state.index < t.q.length - 1) nav.append(btn('다음 문제 →', () => move(state.index + 1), '', busy));
    else nav.append(btn('내 답변 모아 보기 →', () => go('result'), '', busy));
    rec.append(nav);
    $view.append(rec);

    $view.append(btn(state.showSample ? '샘플 답변 숨기기' : '샘플 답변 보기', () => { state.showSample = !state.showSample; render(); }, 'big', busy));
    if (!state.showSample) return;
    q.sample.forEach(([en, ko], i) => {
      const id = `${t.name}/${state.index}/${i}`, result = state.follow[id], mine = job && job.id === id;
      const c = el('div', { className: 'card' },
        el('div', { className: 'en', textContent: en }),
        el('div', { className: 'muted', textContent: ko }),
        el('div', { className: 'row' },
          btn('🔊 듣기', () => speak(en), '', busy),
          mine ? btn('■ 끝', () => job.stop(), 'rec', !!job.stopping)
               : btn('🎤 따라 읽기', () => follow(id, en), '', busy)));
      if (result) {
        const line = el('div');
        for (const w of result.words) line.append(el('span', { className: w.ok ? 'ok' : 'bad', textContent: w.word }), ' ');
        c.append(line, el('div', { className: 'muted', textContent: result.good === result.words.length ? '모두 통과!' : `${result.words.length}개 중 ${result.good}개 통과. 빨간 단어를 다시 연습하세요.` }));
      }
      $view.append(c);
    });
  },
  result() {
    if (!state.answers.length) { $view.append(el('p', { textContent: '아직 녹음한 답변이 없어요.' })); return; }
    $view.append(el('p', { className: 'muted', textContent: `${state.topic} · 아래 버튼으로 복사한 뒤 Claude 앱에 붙여넣으면 채점해 줍니다.` }));
    const text = gradingText();
    const box = el('textarea', { value: text, readOnly: true });
    $view.append(btn('1. 채점용으로 복사', async () => {
      try { await navigator.clipboard.writeText(text); toast('복사했어요.'); }
      catch (e) { box.select(); document.execCommand('copy'); toast('복사가 안 됐으면 아래 글을 길게 눌러 복사하세요.'); }
    }, 'primary big'),
      el('a', { className: 'btn big', href: 'https://claude.ai/new', target: '_blank', rel: 'noopener', textContent: '2. Claude 열고 붙여넣기' }));
    for (const a of state.answers) $view.append(el('div', { className: 'card' },
      el('div', { className: 'muted', textContent: `문제 ${a.number} · ${a.type}` }),
      el('p', { textContent: a.speech.transcript }),
      el('div', { className: 'muted', textContent: '약한 단어: ' + (a.speech.weak_words.map(w => w.word).join(', ') || '없음') })));
    $view.append(box);
  },
  settings() {
    const key = el('input', { type: 'password', value: state.key, autocomplete: 'off' });
    const region = el('input', { value: state.region, autocapitalize: 'none' });
    const save = () => {
      state.key = key.value.trim(); state.region = region.value.trim().toLowerCase().replace(/\s/g, '');
      store.set('key', state.key); store.set('region', state.region); voiceCache.clear();
    };
    $view.append(el('div', { className: 'card' },
      el('div', { textContent: 'Azure Speech 키 (KEY 1)' }), key,
      el('div', { textContent: '지역' }), region,
      btn('저장하고 소리 확인', () => { save(); toast('저장했어요. 영어가 들리면 성공입니다.'); speak('Hello. Let us practice.'); }, 'primary big'),
      el('p', { className: 'muted', textContent: '키는 이 휴대폰의 브라우저에만 저장됩니다. 함께 쓰는 휴대폰에는 넣지 마세요.' }),
      btn('키 지우기', () => { key.value = ''; save(); toast('지웠어요.'); })));
  }
};
function render() {
  const y = window.scrollY;
  $view.textContent = '';
  views[state.tab]();
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('on', b.dataset.tab === state.tab));
  window.scrollTo(0, y);
}
document.querySelectorAll('nav button').forEach(b => b.onclick = () => go(b.dataset.tab));
if (state.topic && !topic()) state.topic = null;
if (!state.key) state.tab = 'settings';
render();
