/* 王者 5V5 随机组队前端 */

function getUuid() {
  let uuid = localStorage.getItem('hok_uuid');
  if (!uuid) {
    uuid = (crypto.randomUUID && crypto.randomUUID()) ||
      'u-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    localStorage.setItem('hok_uuid', uuid);
  }
  return uuid;
}

const uuid = getUuid();
const params = new URLSearchParams(location.search);
const roomId = params.get('room') || 'lobby';

const socket = io({ transports: ['websocket', 'polling'] });
let roomState = null;
let joined = false;

// DOM
const $ = (id) => document.getElementById(id);
const joinPanel = $('joinPanel');
const hallPanel = $('hallPanel');
const resultPanel = $('resultPanel');
const toast = $('toast');

function showToast(msg) {
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => toast.classList.add('hidden'), 2200);
}

function copyText(text, okMsg) {
  const done = () => showToast(okMsg || '已复制');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}
function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch (e) { showToast('复制失败，请手动复制'); }
  document.body.removeChild(ta);
}

function me() {
  return roomState && roomState.players.find(p => p.uuid === uuid);
}

// 加入房间
$('joinForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('nameInput').value.trim();
  if (!name) return showToast('请先输入代号');
  $('enterBtn').disabled = true;
  socket.emit('room:join', { roomId, uuid, name }, (res) => {
    $('enterBtn').disabled = false;
    if (!res || !res.ok) {
      showToast((res && res.msg) || '加入失败');
      return;
    }
    joined = true;
    roomState = res.state;
    render();
  });
});

socket.on('room:update', (state) => {
  roomState = state;
  // 若自己已在玩家列表中，标记为已加入（断线重连场景）
  if (state.players.some(p => p.uuid === uuid)) joined = true;
  render();
});

socket.on('room:kicked', () => {
  joined = false;
  roomState = null;
  showToast('你已被房主移出房间');
  render();
});

socket.on('connect', () => { $('onlineTip').textContent = '已连接 · 实时同步'; });
socket.on('disconnect', () => { $('onlineTip').textContent = '连接中断，正在重连…'; });

function render() {
  if (!joined || !roomState) {
    joinPanel.classList.remove('hidden');
    hallPanel.classList.add('hidden');
    resultPanel.classList.add('hidden');
    return;
  }
  joinPanel.classList.add('hidden');

  if (roomState.state === 'result' && roomState.result) {
    hallPanel.classList.add('hidden');
    resultPanel.classList.remove('hidden');
    renderResult();
  } else {
    resultPanel.classList.add('hidden');
    hallPanel.classList.remove('hidden');
    renderHall();
  }
}

function renderHall() {
  const my = me();
  const isOwner = !!(my && my.isOwner);
  $('waitCount').textContent = roomState.onlineCount + '/10';
  $('ownerTip').textContent = isOwner ? '你是房主，满 10 人后可开始抽签' : '首位加入者默认为房主';

  const grid = $('playerGrid');
  grid.innerHTML = '';
  roomState.players.forEach((p) => {
    const chip = document.createElement('div');
    chip.className = 'player-chip' + (p.online ? '' : ' offline');
    chip.innerHTML =
      '<span class="dot"></span>' +
      (p.isOwner ? '<span class="crown">♛</span>' : '') +
      '<span class="pname">' + escapeHtml(p.name) + '</span>';
    if (isOwner && !p.isOwner) {
      chip.style.cursor = 'pointer';
      chip.title = '点击踢出该玩家';
      chip.addEventListener('click', () => {
        if (confirm('确定将「' + p.name + '」移出房间？')) {
          socket.emit('room:kick', { roomId, uuid, targetUuid: p.uuid });
        }
      });
    }
    grid.appendChild(chip);
  });
  for (let i = roomState.players.length; i < 10; i++) {
    const empty = document.createElement('div');
    empty.className = 'player-chip empty';
    empty.textContent = '虚位以待';
    grid.appendChild(empty);
  }

  const startBtn = $('startBtn');
  startBtn.disabled = !(isOwner && roomState.onlineCount === 10);
  $('ownerActions').style.display = isOwner ? 'block' : 'none';
  $('waitHint').textContent = isOwner
    ? (roomState.onlineCount === 10 ? '人已满员，可以开始抽签' : '还在等朋友加入…')
    : '等待房主开始抽签…';
}

function renderResult() {
  $('gameTag').textContent = 'GAME ' + roomState.gameCount;
  fillTeam('blueTeam', roomState.result.blue);
  fillTeam('redTeam', roomState.result.red);

  const my = me();
  const isOwner = !!(my && my.isOwner);
  const box = $('resultActions');
  box.innerHTML = '';
  box.style.display = isOwner ? 'block' : 'none';
  if (isOwner) {
    const redraw = document.createElement('button');
    redraw.className = 'btn primary block';
    redraw.textContent = '重新抽签（队伍/位置/英雄全洗）';
    redraw.addEventListener('click', () => socket.emit('room:draw', { roomId, uuid }));
    const reset = document.createElement('button');
    reset.className = 'btn ghost block';
    reset.textContent = '重置准备，开始下一局';
    reset.addEventListener('click', () => socket.emit('room:reset', { roomId, uuid }));
    box.appendChild(redraw);
    box.appendChild(reset);
  }
}

function fillTeam(elId, list) {
  const el = $(elId);
  el.innerHTML = '';
  list.forEach((item) => {
    const slot = document.createElement('div');
    slot.className = 'slot';
    slot.innerHTML =
      '<div class="pos">' + item.position + '</div>' +
      '<div class="who">' + escapeHtml(item.name) + '</div>' +
      '<div class="hero">' + escapeHtml(item.hero) + '</div>';
    el.appendChild(slot);
  });
}

function buildReport() {
  const r = roomState.result;
  let txt = '【GAME ' + roomState.gameCount + ' 战报】\n';
  txt += '蓝色方\n' + r.blue.map(x => x.position + ' ' + x.name + ' - ' + x.hero).join('\n');
  txt += '\n红色方\n' + r.red.map(x => x.position + ' ' + x.name + ' - ' + x.hero).join('\n');
  return txt;
}

$('copyLinkBtn').addEventListener('click', () => copyText(location.href, '链接已复制，发群里'));
$('copyReportBtn').addEventListener('click', () => {
  if (roomState && roomState.result) copyText(buildReport(), '战报已复制');
});

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

render();
