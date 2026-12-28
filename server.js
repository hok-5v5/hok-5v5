const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { HEROES } = require('./data/heroes');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;
const NAME_MAX = 10;
const POSITIONS = ['对抗路', '打野', '中路', '射手', '辅助'];
const OFFLINE_GRACE_MS = 60 * 1000; // 掉线后 60 秒内可重连恢复
const ROOM_TTL_MS = 24 * 60 * 60 * 1000; // 房间 24 小时过期

app.use(express.static(path.join(__dirname, 'public')));

// 房间内存表：roomId -> room
const rooms = {};

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function getRoom(roomId) {
  return rooms[roomId];
}

function onlinePlayers(room) {
  return room.players.filter(p => p.online);
}

function findOwner(room) {
  return room.players.find(p => p.isOwner && p.online);
}

// 核心抽签：随机分队、随机位置、按位置随机英雄且全局不重复
function drawLot(room) {
  const players = shuffle(onlinePlayers(room));
  const blueSrc = players.slice(0, 5);
  const redSrc = players.slice(5, 10);

  const usedHeroes = new Set();

  function buildTeam(src) {
    const order = shuffle(src);
    return POSITIONS.map((position, idx) => {
      const player = order[idx];
      const pool = HEROES.filter(h => h.lanes.includes(position) && !usedHeroes.has(h.name));
      const hero = pool[Math.floor(Math.random() * pool.length)].name;
      usedHeroes.add(hero);
      return {
        position,
        uuid: player.uuid,
        name: player.name,
        hero
      };
    });
  }

  return {
    blue: buildTeam(blueSrc),
    red: buildTeam(redSrc)
  };
}

function roomState(room) {
  return {
    roomId: room.roomId,
    state: room.state,
    gameCount: room.gameCount,
    onlineCount: onlinePlayers(room).length,
    players: room.players.map(p => ({
      uuid: p.uuid,
      name: p.name,
      isOwner: p.isOwner,
      online: p.online
    })),
    result: room.result
  };
}

function broadcast(room) {
  room.lastActive = Date.now();
  io.to(room.roomId).emit('room:update', roomState(room));
}

function isOwnerOnline(room, uuid) {
  const p = room.players.find(x => x.uuid === uuid);
  return !!(p && p.isOwner && p.online);
}

io.on('connection', (socket) => {
  socket.on('room:join', (payload = {}, ack) => {
    const { roomId = 'lobby', uuid, name } = payload;
    const cleanName = String(name || '').trim().slice(0, NAME_MAX);

    if (!uuid || !cleanName) {
      return ack && ack({ ok: false, msg: '代号不能为空' });
    }

    let room = getRoom(roomId);
    if (!room) {
      room = {
        roomId,
        players: [],
        state: 'waiting',
        result: null,
        gameCount: 0,
        lastActive: Date.now()
      };
      rooms[roomId] = room;
    }

    // 同一设备断线重连：恢复身份
    const existing = room.players.find(p => p.uuid === uuid);
    if (existing) {
      if (existing.removeTimer) {
        clearTimeout(existing.removeTimer);
        existing.removeTimer = null;
      }
      existing.online = true;
      existing.id = socket.id;
      existing.name = cleanName;
      socket.join(roomId);
      broadcast(room);
      return ack && ack({ ok: true, state: roomState(room) });
    }

    // 新加入：代号不能与在线玩家重复
    if (onlinePlayers(room).some(p => p.name === cleanName)) {
      return ack && ack({ ok: false, msg: '代号已存在，换一个' });
    }
    if (onlinePlayers(room).length >= MAX_PLAYERS) {
      return ack && ack({ ok: false, msg: '房间已满（10/10）' });
    }

    const player = {
      id: socket.id,
      uuid,
      name: cleanName,
      isOwner: room.players.length === 0,
      online: true,
      removeTimer: null
    };
    room.players.push(player);
    socket.join(roomId);
    broadcast(room);
    ack && ack({ ok: true, state: roomState(room) });
  });

  // 房主抽签 / 重新抽签
  socket.on('room:draw', (payload = {}) => {
    const { roomId = 'lobby', uuid } = payload;
    const room = getRoom(roomId);
    if (!room || !isOwnerOnline(room, uuid)) return;
    if (onlinePlayers(room).length !== MAX_PLAYERS) return;

    room.result = drawLot(room);
    room.state = 'result';
    room.gameCount += 1;
    broadcast(room);
  });

  // 房主重置回等候区，开始下一局
  socket.on('room:reset', (payload = {}) => {
    const { roomId = 'lobby', uuid } = payload;
    const room = getRoom(roomId);
    if (!room || !isOwnerOnline(room, uuid)) return;

    // 清理掉线玩家，腾出位置
    room.players = room.players.filter(p => p.online);
    if (room.players.length > 0 && !findOwner(room)) {
      room.players[0].isOwner = true;
    }
    room.state = 'waiting';
    room.result = null;
    broadcast(room);
  });

  // 房主踢人
  socket.on('room:kick', (payload = {}) => {
    const { roomId = 'lobby', uuid, targetUuid } = payload;
    const room = getRoom(roomId);
    if (!room || !isOwnerOnline(room, uuid)) return;

    const target = room.players.find(p => p.uuid === targetUuid);
    if (!target || target.isOwner) return;
    if (target.removeTimer) clearTimeout(target.removeTimer);
    room.players = room.players.filter(p => p.uuid !== targetUuid);
    io.in(roomId).fetchSockets().then(sockets => {
      const sock = sockets.find(s => s.id === target.id);
      if (sock) {
        sock.leave(roomId);
        sock.emit('room:kicked');
      }
      broadcast(room);
    });
  });

  socket.on('disconnect', () => {
    for (const room of Object.values(rooms)) {
      const player = room.players.find(p => p.id === socket.id);
      if (!player) continue;

      player.online = false;
      player.removeTimer = setTimeout(() => {
        const wasOwner = player.isOwner;
        room.players = room.players.filter(p => p.uuid !== player.uuid);
        // 房主宽限期超时未回：转让给最早的在线玩家
        if (wasOwner) {
          const next = onlinePlayers(room)[0];
          if (next) next.isOwner = true;
        }
        broadcast(room);
      }, OFFLINE_GRACE_MS);

      // 宽限期内保留房主身份，重连即可恢复，不立即转让
      broadcast(room);
    }
  });
});

// 定时清理过期房间
setInterval(() => {
  const now = Date.now();
  for (const [id, room] of Object.entries(rooms)) {
    if (now - room.lastActive > ROOM_TTL_MS) delete rooms[id];
  }
}, 30 * 60 * 1000);

server.listen(PORT, () => {
  console.log(`王者 5V5 组队服务已启动: http://localhost:${PORT}`);
});
