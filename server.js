// ═══════════════════════════════════════════════════════════════
//  Random Events Survival — Multiplayer Server
//  Usage: npm install ws && node server.js
//  Runs on port 3000 by default (set PORT env to change)
// ═══════════════════════════════════════════════════════════════

const WebSocket = require('ws');
const PORT = process.env.PORT || 3000;
const wss = new WebSocket.Server({ port: PORT });

console.log(`\n  ⚡ Random Events Survival Server`);
console.log(`  ─────────────────────────────────`);
console.log(`  Listening on ws://localhost:${PORT}\n`);

// ═══════ SEEDED RNG (must match client) ═══════
class RNG {
  constructor(s) { this.s = s >>> 0; }
  next() { this.s = (this.s * 1664525 + 1013904223) & 0xFFFFFFFF; return (this.s >>> 0) / 0xFFFFFFFF; }
  int(a, b) { return Math.floor(this.next() * (b - a + 1)) + a; }
}

const EVENT_COUNT = 12;
const EVENT_INTERVAL = 10;
const EVENT_DURATION = 8;
const EVENT_NAMES = [
  'Meteors', 'Laser Sweep', 'Lava Rising', 'Ice Slip', 'Gravity Flip',
  'Bomb Drops', 'Walls Closing', 'Fog', 'Speed Up', 'Spikes',
  'Homing Orbs', 'Earthquake'
];

const rooms = new Map();
let nextPlayerId = 1;

function genId() { return 'P' + (nextPlayerId++).toString(36).toUpperCase().padStart(4, '0'); }

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = '';
    for (let i = 0; i < 5; i++) code += chars[Math.floor(Math.random() * chars.length)];
  } while (rooms.has(code));
  return code;
}

class Room {
  constructor(code, hostWs, hostId) {
    this.code = code;
    this.hostId = hostId;
    this.state = 'lobby';
    this.players = new Map();
    this.seed = 0;
    this.events = [];
    this.startTime = 0;
    this.currentEventNum = -1;
    this.eventInterval = null;
    this._lastBroadcastCalm = -1;
    this.addPlayer(hostId, hostWs, true);
  }

  addPlayer(id, ws, isHost = false) {
    const num = this.players.size + 1;
    this.players.set(id, { ws, name: 'Player ' + num, alive: true, isHost });
    ws._playerId = id;
    ws._roomCode = this.code;
  }

  removePlayer(id) {
    this.players.delete(id);
    if (this.players.size === 0) {
      this.cleanup();
      rooms.delete(this.code);
      console.log(`  Room ${this.code} closed (empty)`);
      return;
    }
    if (id === this.hostId) {
      const firstId = this.players.keys().next().value;
      this.hostId = firstId;
      this.players.get(firstId).isHost = true;
      console.log(`  Room ${this.code}: new host is ${firstId}`);
    }
    this.broadcastPlayerList();
    if (this.state === 'ingame') {
      this.broadcast({ type: 'playerDied', id });
      this.checkAllDead();
    }
  }

  getPlayerList() {
    const list = [];
    for (const [id, p] of this.players) {
      list.push({ id, name: p.name, isHost: p.isHost });
    }
    return list;
  }

  broadcastPlayerList() {
    this.broadcast({ type: 'playerList', players: this.getPlayerList() });
  }

  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const [, p] of this.players) {
      if (p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
    }
  }

  broadcastExcept(excludeId, msg) {
    const data = JSON.stringify(msg);
    for (const [id, p] of this.players) {
      if (id !== excludeId && p.ws.readyState === WebSocket.OPEN) p.ws.send(data);
    }
  }

  startGame() {
    if (this.state !== 'lobby') return;
    this.state = 'ingame';
    this.seed = (Date.now() & 0xFFFFFF);
    this.startTime = Date.now();
    this.currentEventNum = -1;
    this._lastBroadcastCalm = -1;

    const rng = new RNG(this.seed);
    this.events = [];
    for (let i = 0; i < 200; i++) this.events.push(rng.int(0, EVENT_COUNT - 1));

    for (const [, p] of this.players) p.alive = true;

    this.broadcast({
      type: 'gameStart',
      seed: this.seed,
      players: this.getPlayerList(),
    });

    console.log(`  Room ${this.code}: game started (seed=${this.seed}, ${this.players.size} players)`);
    this.eventInterval = setInterval(() => this.tickEvents(), 500);
  }

  tickEvents() {
    if (this.state !== 'ingame') return;
    const elapsed = (Date.now() - this.startTime) / 1000;
    const eventNum = Math.floor(elapsed / EVENT_INTERVAL);
    const timeInCycle = elapsed % EVENT_INTERVAL;

    if (eventNum !== this.currentEventNum && eventNum < this.events.length) {
      this.currentEventNum = eventNum;
      const eventIndex = this.events[eventNum];
      console.log(`  Room ${this.code}: Event #${eventNum} → ${EVENT_NAMES[eventIndex]}`);
      this.broadcast({ type: 'event', eventIndex, eventNum });
    }

    if (timeInCycle > EVENT_DURATION && this._lastBroadcastCalm !== eventNum) {
      this._lastBroadcastCalm = eventNum;
      this.broadcast({ type: 'calm' });
    }
  }

  handleDeath(playerId, score) {
    const p = this.players.get(playerId);
    if (!p) return;
    p.alive = false;
    console.log(`  Room ${this.code}: ${playerId} died at ${score.toFixed(1)}s`);
    this.broadcast({ type: 'playerDied', id: playerId, score });
    this.checkAllDead();
  }

  checkAllDead() {
    let anyAlive = false;
    for (const [, p] of this.players) { if (p.alive) { anyAlive = true; break; } }
    if (!anyAlive) {
      this.state = 'ended';
      this.broadcast({ type: 'gameOver' });
      console.log(`  Room ${this.code}: all players dead — game over`);
      this.cleanup();
    }
  }

  cleanup() {
    if (this.eventInterval) { clearInterval(this.eventInterval); this.eventInterval = null; }
  }
}

// ═══════ CONNECTION HANDLER ═══════
wss.on('connection', (ws) => {
  console.log('  ✦ New connection');

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {
      case 'host': {
        const id = genId();
        const code = genRoomCode();
        const room = new Room(code, ws, id);
        rooms.set(code, room);
        ws.send(JSON.stringify({ type: 'hosted', id, room: code, players: room.getPlayerList() }));
        console.log(`  Room ${code} created by ${id}`);
        break;
      }
      case 'join': {
        const code = (msg.room || '').toUpperCase();
        const room = rooms.get(code);
        if (!room) { ws.send(JSON.stringify({ type: 'error', message: 'Room not found' })); return; }
        if (room.state !== 'lobby') { ws.send(JSON.stringify({ type: 'error', message: 'Game already in progress' })); return; }
        if (room.players.size >= 10) { ws.send(JSON.stringify({ type: 'error', message: 'Room is full' })); return; }
        const id = genId();
        room.addPlayer(id, ws);
        ws.send(JSON.stringify({ type: 'joined', id, room: code, players: room.getPlayerList() }));
        room.broadcastPlayerList();
        console.log(`  ${id} joined room ${code} (${room.players.size} players)`);
        break;
      }
      case 'start': {
        const room = rooms.get(ws._roomCode);
        if (!room) return;
        if (ws._playerId !== room.hostId) { ws.send(JSON.stringify({ type: 'error', message: 'Only the host can start' })); return; }
        room.startGame();
        break;
      }
      case 'pos': {
        const room = rooms.get(ws._roomCode);
        if (!room || room.state !== 'ingame') return;
        room.broadcastExcept(ws._playerId, { type: 'playerPos', id: ws._playerId, x: msg.x, y: msg.y });
        break;
      }
      case 'death': {
        const room = rooms.get(ws._roomCode);
        if (!room || room.state !== 'ingame') return;
        room.handleDeath(ws._playerId, msg.score || 0);
        break;
      }
    }
  });

  ws.on('close', () => {
    const roomCode = ws._roomCode;
    const playerId = ws._playerId;
    if (roomCode && playerId) {
      const room = rooms.get(roomCode);
      if (room) { room.removePlayer(playerId); console.log(`  ${playerId} disconnected from room ${roomCode}`); }
    }
  });

  ws.on('error', () => {});
});

process.on('SIGINT', () => {
  console.log('\n  Shutting down...');
  for (const [, room] of rooms) room.cleanup();
  wss.close(() => process.exit(0));
});
