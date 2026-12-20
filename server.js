const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

const COLORS = ['verde', 'rosa', 'azul', 'rojo', 'naranja'];
const rooms = new Map();

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

// Genera las 60 fichas equilibradas en puntos (1, 2 o 3)
function createDeck() {
  const deck = [];
  let num = 1;
  // Distribución equilibrada: 20 de 1pt, 20 de 2pts, 20 de 3pts
  const pointPattern = [1, 2, 3, 2, 1, 3, 1, 3, 2, 2, 3, 1];
  for (let c = 0; c < COLORS.length; c++) {
    for (let i = 0; i < 12; i++) {
      deck.push({
        id: num,
        number: num,
        color: COLORS[c],
        points: pointPattern[i],
        revealed: false,
        tilted: false // true si falló una comparación (inclinada)
      });
      num++;
    }
  }
  return shuffle(deck);
}

function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function startGame(room) {
  const deck = createDeck();
  const handSize = room.players.length === 2 ? 7 : 6;

  room.players.forEach(p => {
    const hand = deck.splice(0, handSize).sort((a, b) => a.number - b.number);
    p.hand = hand;
    p.eliminated = false;
  });

  room.centerDeck = deck.map(t => ({ ...t, faceUp: false }));
  room.turnIndex = 0;
  room.step = 'FLIP'; // 'FLIP' | 'ACTION' | 'GUESS' | 'GAMEOVER'
  room.activeTile = null;
  room.winner = null;
  room.log = [`¡Comienza la partida! Turno de ${room.players[0].name}.`];
  room.started = true;
}

// Filtra el estado para que cada jugador SOLO vea sus propios números
function broadcastState(room) {
  room.players.forEach((recipient, rIndex) => {
    if (recipient.ws.readyState !== WebSocket.OPEN) return;

    const sanitizedPlayers = room.players.map((p, pIndex) => {
      const isMe = pIndex === rIndex;
      return {
        id: p.id,
        name: p.name,
        isMe,
        eliminated: p.eliminated,
        hand: p.hand.map(tile => ({
          id: tile.id,
          color: tile.color,
          points: tile.points,
          tilted: tile.tilted,
          revealed: tile.revealed,
          // Solo ves el número si es tuyo, si ya fue revelado o si terminó el juego
          number: (isMe || tile.revealed || room.step === 'GAMEOVER') ? tile.number : null
        }))
      };
    });

    const sanitizedCenter = room.centerDeck.map((t, idx) => ({
      index: idx,
      faceUp: t.faceUp,
      color: t.faceUp ? t.color : null,
      points: t.faceUp ? t.points : null,
      number: t.faceUp ? t.number : null
    }));

    recipient.ws.send(JSON.stringify({
      type: 'STATE_UPDATE',
      roomCode: room.code,
      started: room.started,
      players: sanitizedPlayers,
      centerDeck: sanitizedCenter,
      turnIndex: room.turnIndex,
      isMyTurn: room.turnIndex === rIndex && room.step !== 'GAMEOVER',
      step: room.step,
      activeTile: room.activeTile,
      log: room.log.slice(-6),
      winner: room.winner
    }));
  });
}

function nextTurn(room) {
  if (room.step === 'GAMEOVER') return;
  let attempts = 0;
  do {
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    attempts++;
  } while (room.players[room.turnIndex].eliminated && attempts < room.players.length);

  const activePlayers = room.players.filter(p => !p.eliminated);
  if (activePlayers.length === 1) {
    room.step = 'GAMEOVER';
    room.winner = activePlayers[0].name;
    room.log.push(`🏆 ¡${room.winner} gana por ser el último en pie!`);
  } else {
    room.step = 'FLIP';
    room.activeTile = null;
    room.log.push(`Turno de ${room.players[room.turnIndex].name}.`);
  }
}

wss.on('connection', (ws) => {
  let currentRoom = null;
  let playerId = Math.random().toString(36).substring(2, 9);

  ws.on('message', (raw) => {
    let data;
    try { data = JSON.parse(raw); } catch { return; }

    if (data.type === 'CREATE_ROOM') {
      const code = generateRoomCode();
      const room = {
        code,
        players: [{ id: playerId, name: data.name || 'Jugador 1', ws, hand: [] }],
        started: false,
        log: []
      };
      rooms.set(code, room);
      currentRoom = room;
      broadcastState(room);
    }

    if (data.type === 'JOIN_ROOM') {
      const code = (data.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return ws.send(JSON.stringify({ type: 'ERROR', message: 'Sala no encontrada.' }));
      if (room.started) return ws.send(JSON.stringify({ type: 'ERROR', message: 'La partida ya empezó.' }));
      if (room.players.length >= 4) return ws.send(JSON.stringify({ type: 'ERROR', message: 'Sala llena (máx. 4).' }));

      room.players.push({ id: playerId, name: data.name || `Jugador ${room.players.length + 1}`, ws, hand: [] });
      currentRoom = room;
      broadcastState(room);
    }

    if (!currentRoom) return;
    const playerIdx = currentRoom.players.findIndex(p => p.id === playerId);
    if (playerIdx === -1) return;

    if (data.type === 'START_GAME' && playerIdx === 0 && currentRoom.players.length >= 2) {
      startGame(currentRoom);
      broadcastState(currentRoom);
    }

    // Validar que sea el turno del jugador
    if (!currentRoom.started || currentRoom.turnIndex !== playerIdx) return;
    const player = currentRoom.players[playerIdx];

    // PASO 1: Voltear ficha del centro
    if (data.type === 'FLIP_CENTER' && currentRoom.step === 'FLIP') {
      const tile = currentRoom.centerDeck[data.index];
      if (!tile || tile.faceUp) return;
      tile.faceUp = true;
      currentRoom.activeTile = tile;
      currentRoom.step = 'ACTION';
      currentRoom.log.push(`${player.name} volteó el ${tile.number} (${tile.color}, ${tile.points} pts).`);
      broadcastState(currentRoom);
    }

    // PASO 2A: Clasificar (insertar en su atril manteniendo orden ascendente)
    if (data.type === 'ACTION_CLASSIFY' && currentRoom.step === 'ACTION') {
      const tile = { ...currentRoom.activeTile, revealed: true, tilted: false };
      player.hand.push(tile);
      player.hand.sort((a, b) => a.number - b.number);
      currentRoom.centerDeck = currentRoom.centerDeck.filter(t => t.id !== tile.id);
      currentRoom.log.push(`${player.name} clasificó el ${tile.number} en su atril.`);
      nextTurn(currentRoom);
      broadcastState(currentRoom);
    }

    // PASO 2B: Comparar puntos con una ficha oculta propia
    if (data.type === 'ACTION_COMPARE' && currentRoom.step === 'ACTION') {
      const targetTile = player.hand[data.handIndex];
      if (!targetTile || targetTile.revealed) return;
      const centerTile = currentRoom.activeTile;
      const match = targetTile.points === centerTile.points;

      if (match) {
        currentRoom.log.push(`✅ ¡Coincide! La ficha #${data.handIndex + 1} de ${player.name} también vale ${centerTile.points} pts.`);
      } else {
        targetTile.tilted = true;
        currentRoom.log.push(`❌ No coincide (${centerTile.points} pts). La ficha #${data.handIndex + 1} de ${player.name} queda inclinada.`);
      }
      nextTurn(currentRoom);
      broadcastState(currentRoom);
    }

    // ACCIÓN OPCIONAL: Intentar adivinar las 5 fichas (o toda la mano) para ganar
    if (data.type === 'GUESS_HAND' && currentRoom.step === 'ACTION') {
      const guesses = data.guesses; // Array de números propuestos
      const allCorrect = player.hand.every((t, i) => Number(guesses[i]) === t.number);
      if (allCorrect) {
        currentRoom.step = 'GAMEOVER';
        currentRoom.winner = player.name;
        currentRoom.log.push(`🎉 ¡${player.name} dedujo todas sus fichas correctamente y gana!`);
      } else {
        player.eliminated = true;
        currentRoom.log.push(`💥 ¡${player.name} falló su deducción final y queda eliminado!`);
        nextTurn(currentRoom);
      }
      broadcastState(currentRoom);
    }
  });

  ws.on('close', () => {
    if (!currentRoom) return;
    currentRoom.players = currentRoom.players.filter(p => p.id !== playerId);
    if (currentRoom.players.length === 0) {
      rooms.delete(currentRoom.code);
    } else {
      currentRoom.log.push('Un jugador se desconectó.');
      broadcastState(currentRoom);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Servidor ¡Got Five! corriendo en http://localhost:${PORT}`));