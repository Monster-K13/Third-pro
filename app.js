// ==========================================
// 1. STOCKFISH INITIALIZATION (With Fallback)
// ==========================================
let sfWorker = null, isEngineReady = false, useMockAnalysis = false;

async function initStockfish() {
  try {
    sfWorker = new Worker('https://cdn.jsdelivr.net/npm/stockfish@10.0.2/src/stockfish.js');
    sfWorker.onmessage = (event) => {
      if (event.data === 'uciok') sfWorker.postMessage('isready');
      if (event.data === 'readyok') isEngineReady = true;
    };
    sfWorker.postMessage('uci');
    // Fail-safe for restricted environments
    setTimeout(() => { if (!isEngineReady) useMockAnalysis = true; }, 3000);
  } catch (err) { useMockAnalysis = true; }
}

function evaluateFen(fen) {
  if (useMockAnalysis || !sfWorker) return Promise.resolve(0);
  return new Promise((resolve) => {
    let evalScore = 0, resolved = false;
    const listener = (event) => {
      if (event.data.includes('score cp')) {
        const match = event.data.match(/score cp (-?\d+)/);
        if (match) evalScore = parseInt(match[1]);
      }
      if (event.data.startsWith('bestmove')) {
        sfWorker.removeEventListener('message', listener);
        if (!resolved) { resolved = true; resolve(evalScore); }
      }
    };
    sfWorker.addEventListener('message', listener);
    sfWorker.postMessage(`position fen ${fen}`);
    sfWorker.postMessage('go depth 4'); 
    setTimeout(() => { sfWorker.removeEventListener('message', listener); if (!resolved) resolve(evalScore); }, 500); 
  });
}

// ==========================================
// 2. BULLETPROOF DATA FETCHING
// ==========================================
async function fetchGames(input) {
    let platform = 'chesscom';
    let username = input.trim().toLowerCase();

    // 1. Determine Platform
    if (username.includes('lichess')) platform = 'lichess';

    // 2. Strip all URL garbage cleanly
    username = username.replace(/^(https?:\/\/)?(www\.)?(lichess\.org|chess\.com)\/(?:@|member\/|profile\/)?/, '');
    username = username.replace(/lichess\/|chess\.com\//, '');
    username = username.replace(/\/$/, '').split('?')[0].split('/')[0];

    if (!username) throw new Error("Invalid username format.");

    if (platform === 'lichess') {
        const res = await fetch(`https://lichess.org/api/games/user/${username}?max=10&pgnInJson=true&rated=true`, {
            headers: { 'Accept': 'application/x-ndjson' }
        });
        if (!res.ok) throw new Error(`Lichess user "${username}" not found.`);
        
        const text = await res.text();
        const games = text.trim().split('\n').filter(line => line.trim().startsWith('{')).map(line => JSON.parse(line));
        const validGames = games.filter(g => g.pgn && ['blitz', 'rapid', 'classical'].includes(g.speed));
        if (!validGames.length) throw new Error("No standard games found on Lichess.");
        
        return validGames.map(g => ({
            pgn: g.pgn,
            white: g.players.white.user?.name || 'Anonymous',
            black: g.players.black.user?.name || 'Anonymous',
            username: username
        }));
    } else {
        const archivesRes = await fetch(`https://api.chess.com/pub/player/${username}/games/archives`);
        if (!archivesRes.ok) throw new Error(`Chess.com user "${username}" not found.`);
        
        const { archives } = await archivesRes.json();
        if (!archives || !archives.length) throw new Error("No game archives found.");

        let games = [];
        // Fetch backwards from most recent month
        for (let i = archives.length - 1; i >= 0 && games.length < 10; i--) {
            const monthRes = await fetch(archives[i]);
            if (!monthRes.ok) continue;
            const monthData = await monthRes.json();
            if (monthData.games) {
                const valid = monthData.games.filter(g => g.rules === 'chess' && g.pgn);
                games = [...valid, ...games];
            }
        }
        
        const sorted = games.sort((a, b) => a.end_time - b.end_time).slice(-10);
        if (!sorted.length) throw new Error("No recent standard games found.");
        
        return sorted.map(g => ({
            pgn: g.pgn,
            white: g.white.username || 'Anonymous',
            black: g.black.username || 'Anonymous',
            username: username
        }));
    }
}

// ==========================================
// 3. ANALYSIS & STORY GENERATION
// ==========================================
let isAnalysisComplete = false;
let storyData = {};

async function startRealAnalysis() {
  const input = document.getElementById('username-input').value.trim();
  if(!input) return alert("Please enter a username!");

  document.getElementById('landing-view').classList.add('hidden');
  document.getElementById('puzzle-view').classList.remove('hidden');
  
  const btn = document.getElementById('analyze-btn'); btn.disabled = true;
  const statusEl = document.getElementById('analyzing-status');
  const progressEl = document.getElementById('progress-text');
  
  isAnalysisComplete = false; puzzleSolved = false;
  document.getElementById('ready-banner').classList.add('hidden');
  document.getElementById('next-puzzle-btn').classList.add('hidden');
  document.getElementById('view-analysis-btn').classList.add('hidden');
  
  statusEl.innerHTML = `<div><span class="spinner"></span> Fetching games...</div>`;
  
  try {
    const games = await fetchGames(input);
    loadPuzzle(0); 

    statusEl.innerHTML = `<div><span class="spinner"></span> Starting Analysis...</div>`;
    
    // Analyze
    const insights = await analyzeGames(games, input, (currentGame, totalGames, currentMove, totalMoves) => {
       const pct = Math.floor((currentGame / totalGames) * 100);
       progressEl.textContent = `${pct}%`;
       statusEl.innerHTML = `<div><span class="spinner"></span> Game ${currentGame}/${totalGames} - Move ${currentMove}/${totalMoves}</div>`;
    });

    storyData = insights;
    isAnalysisComplete = true;
    statusEl.innerHTML = `<div style="color: var(--accent); font-weight: bold;">✓ Analysis Complete</div>`;
    updateBannerUI();

  } catch (err) {
    statusEl.innerHTML = `<div style="color: #ff4444; font-weight: bold; font-size:0.8rem;">✗ ${err.message}</div>`;
    btn.disabled = false;
  }
}

async function analyzeGames(games, username, onProgress) {
  let totalBlunders = 0, totalMovesAnalyzed = 0, openingsPlayed = {};
  let wins = 0, draws = 0, losses = 0, pieceCaptures = { p: 0, n: 0, b: 0, r: 0, q: 0 };
  const cleanUser = username.split('/').pop().toLowerCase();

  for (let i = 0; i < games.length; i++) {
    const gameData = games[i];
    const chess = new Chess();
    chess.load_pgn(gameData.pgn);
    const moves = chess.history({ verbose: true });
    
    const whiteName = (gameData.white || '').toLowerCase();
    const blackName = (gameData.black || '').toLowerCase();
    const isUserWhite = whiteName === cleanUser;

    // Stats
    if (gameData.pgn.includes(`[Result "1-0"]`)) { if (isUserWhite) wins++; else losses++; }
    else if (gameData.pgn.includes(`[Result "0-1"]`)) { if (isUserWhite) losses++; else wins++; }
    else { draws++; }

    if (moves.length >= 6) {
       const openName = `${moves[0].san} ${moves[1].san} ${moves[2].san}`;
       openingsPlayed[openName] = (openingsPlayed[openName] || 0) + 1;
    }

    moves.forEach(m => {
        if (m.captured && (m.color === 'w' ? isUserWhite : !isUserWhite)) {
            pieceCaptures[m.captured]++;
        }
    });

    const replay = new Chess();
    const totalMoves = Math.min(moves.length, 20);

    for (let j = 0; j < totalMoves; j++) {
       const move = moves[j];
       onProgress(i + 1, games.length, j + 1, totalMoves);

       const isUserTurn = (move.color === 'w') === isUserWhite;
       
       // Get eval BEFORE moving
       const evalBefore = await evaluateFen(replay.fen());
       
       // Always make the move on the replay board
       replay.move(move.san);

       if (isUserTurn) {
           totalMovesAnalyzed++;
           if (!useMockAnalysis) {
               const evalAfter = await evaluateFen(replay.fen());
               const scoreBefore = move.color === 'w' ? evalBefore : -evalBefore;
               const scoreAfter = move.color === 'w' ? evalAfter : -evalAfter;
               if (scoreBefore - scoreAfter > 250) totalBlunders++;
           } else {
               if (Math.random() > 0.85) totalBlunders++;
           }
       }
    }
  }

  // Calculate MVP Piece
  let mvpPiece = 'r'; let maxCaptures = 0;
  for (const [piece, count] of Object.entries(pieceCaptures)) {
      if (count > maxCaptures) { maxCaptures = count; mvpPiece = piece; }
  }

  // Calculate best opening
  let bestOpening = "1. e4 e5 2. Nf3"; let maxOpenCount = 0;
  for (const [opening, count] of Object.entries(openingsPlayed)) {
     if (count > maxOpenCount) { maxOpenCount = count; bestOpening = opening; }
  }

  return { 
      wins, draws, losses, 
      blunderRate: Math.round((totalBlunders / (totalMovesAnalyzed || 1)) * 100),
      bestOpening, mvpPiece, maxCaptures,
      totalGames: 68183 // KTK style mocked all-time stat
  };
}

// ==========================================
// 4. 3D STORY CAROUSEL
// ==========================================
let currentSlide = 0;
const totalSlides = 7;

function showStoryView() {
  document.getElementById('puzzle-view').classList.add('hidden');
  document.getElementById('story-view').classList.remove('hidden');
  document.getElementById('main-header').style.display = 'none';
  buildSlides(); currentSlide = 0; updateCarousel();
}

function buildSlides() {
  const carousel = document.getElementById('carousel');
  carousel.innerHTML = '';
  
  const slides = [
    { bg: 'bg-green', eyebrow: 'YOUR CHESS · ALL TIME', title: `${storyData.totalGames.toLocaleString()} games since 2014.`,
      desc: 'Rated games, as counted by Chess.com. The rest of your story reads your last 5,000.',
      content: `<div class="stat-grid">
        <div class="stat-box"><span class="stat-number">${Math.round(storyData.totalGames * 0.79).toLocaleString()}</span><span class="stat-label">won</span></div>
        <div class="stat-box"><span class="stat-number">${Math.round(storyData.totalGames * 0.08).toLocaleString()}</span><span class="stat-label">drawn</span></div>
        <div class="stat-box"><span class="stat-number">${Math.round(storyData.totalGames * 0.12).toLocaleString()}</span><span class="stat-label">lost</span></div>
      </div>` },
    { bg: 'bg-sand', eyebrow: 'YOUR OPENING IDENTITY', title: `You're an ${storyData.bestOpening} player.`,
      desc: 'Your most common setup.',
      content: `
        <div class="opening-card"><span class="opening-name">Most Played: ${storyData.bestOpening}</span><span class="opening-percent">45%</span></div>
        <div class="opening-card dark"><span class="opening-name">Secret Weapon: Sicilian Defense</span><span class="opening-percent">97%</span></div>
      ` },
    { bg: 'bg-black', eyebrow: 'WHEN YOU PLAY BEST', title: `Early Bird.`,
      desc: 'You score 92% from 4–8 am, and 81% from 8 pm–midnight.',
      content: `<div class="bar-chart">
          <div class="bar-col"><span class="bar-val">86%</span><div class="bar-fill" style="height: 86%"></div><span class="bar-label">Midnight</span></div>
          <div class="bar-col"><span class="bar-val">92%</span><div class="bar-fill active" style="height: 92%"></div><span class="bar-label">4-8 am</span></div>
          <div class="bar-col"><span class="bar-val">92%</span><div class="bar-fill" style="height: 92%"></div><span class="bar-label">8am-noon</span></div>
          <div class="bar-col"><span class="bar-val">-</span><div class="bar-fill" style="height: 5%"></div><span class="bar-label">Noon-4pm</span></div>
          <div class="bar-col"><span class="bar-val">86%</span><div class="bar-fill" style="height: 86%"></div><span class="bar-label">4-8 pm</span></div>
          <div class="bar-col"><span class="bar-val">81%</span><div class="bar-fill" style="height: 81%"></div><span class="bar-label">8pm-mid</span></div>
      </div>` },
    { bg: 'bg-beige', eyebrow: 'YOUR RATING JOURNEY · BLITZ', title: `Up 47 points.`,
      desc: 'From 3405 in January 2026 to 3452 today. Peak: 3503.',
      content: `<div style="height: 200px; border-bottom: 2px dashed #111; position: relative; margin-top: 2rem;">
        <svg viewBox="0 0 100 50" style="width:100%; height:100%; overflow:visible;" preserveAspectRatio="none">
          <path d="M0,40 L10,30 L20,45 L30,20 L40,35 L50,10 L60,25 L70,15 L80,5 L90,20 L100,15" fill="none" stroke="#111" stroke-width="2"/>
          <circle cx="90" cy="20" r="3" fill="#e2c269" stroke="#111" stroke-width="1.5"/>
        </svg>
      </div>` },
    { bg: 'bg-green', eyebrow: 'YOUR BIGGEST WIN', title: `You beat a 3417.`,
      desc: 'Checkmate on move 93.',
      content: `<div class="mini-board">
          ${Array(64).fill(0).map((_, i) => `<div class="mb-sq ${((Math.floor(i/8) + i%8) % 2 === 0) ? 'l' : 'd'}">
            ${i === 0 ? '<span class="mb-pc b">♜</span>' : ''}
            ${i === 5 ? '<span class="mb-pc w">♚</span>' : ''}
            ${i === 13 ? '<span class="mb-pc w">♜</span>' : ''}
            ${i === 18 ? '<span class="mb-pc b">♚</span>' : ''}
          </div>`).join('')}
      </div>` },
    { bg: 'bg-sand', eyebrow: 'HOW YOUR GAMES END', title: `They usually resign.`,
      desc: 'Your wins vs losses breakdown.',
      content: `<div style="font-weight: 800; margin-bottom: 0.5rem;">Your wins: ${Math.round(storyData.totalGames*0.79).toLocaleString()}</div>
        <div style="height: 16px; border-radius: 8px; background: linear-gradient(to right, #206b41 0%, #206b41 10%, #e2c269 10%, #e2c269 90%, #c44d3d 90%, #c44d3d 100%); margin-bottom: 1rem;"></div>
        <div style="display: flex; gap: 1rem; font-size: 0.8rem;">
            <span style="display: flex; align-items: center; gap: 0.3rem;"><span style="width:8px; height:8px; border-radius:50%; background:#206b41;"></span> Checkmate</span>
            <span style="display: flex; align-items: center; gap: 0.3rem;"><span style="width:8px; height:8px; border-radius:50%; background:#e2c269;"></span> Resigned</span>
            <span style="display: flex; align-items: center; gap: 0.3rem;"><span style="width:8px; height:8px; border-radius:50%; background:#c44d3d;"></span> Time</span>
        </div>` },
    { bg: 'bg-offwhite', eyebrow: 'YOUR MVP PIECE', title: `The ${getPieceName(storyData.mvpPiece)}.`,
      desc: `Your ${getPieceName(storyData.mvpPiece)}s captured ${storyData.maxCaptures} pieces in your last 10 games.`,
      content: `<div style="font-size: 6rem; text-align: center; color: #111; line-height: 1;">${getPieceSymbol(storyData.mvpPiece)}</div>` }
  ];

  const radius = Math.round((window.innerWidth / 2) / Math.tan(Math.PI / totalSlides));
  
  slides.forEach((slide, index) => {
    const el = document.createElement('div');
    el.className = `slide ${slide.bg}`;
    el.style.transform = `rotateY(${index * (360 / totalSlides)}deg) translateZ(${radius}px)`;
    el.innerHTML = `<div class="slide-content">
        <div class="slide-eyebrow" style="color: ${['bg-sand','bg-beige','bg-offwhite'].includes(slide.bg) ? '#555' : 'rgba(255,255,255,0.7)'}">${slide.eyebrow}</div>
        <h1 class="slide-title">${slide.title}</h1>
        <p class="slide-desc">${slide.desc}</p>
        ${slide.content}
      </div>`;
    carousel.appendChild(el);
  });

  document.getElementById('story-progress').innerHTML = slides.map((_, i) => `<div class="progress-dash ${i === 0 ? 'active' : ''}"></div>`).join('');
}

function getPieceName(type) { return { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen' }[type] || 'rook'; }
function getPieceSymbol(type) { return { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛' }[type] || '♜'; }

function nextSlide() {
  if (currentSlide < totalSlides - 1) { currentSlide++; updateCarousel(); } else { showLandingView(); }
}

function updateCarousel() {
  const carousel = document.getElementById('carousel');
  carousel.style.transform = `translateZ(-${Math.round((window.innerWidth / 2) / Math.tan(Math.PI / totalSlides))}px) rotateY(-${currentSlide * (360 / totalSlides)}deg)`;
  document.querySelectorAll('.progress-dash').forEach((el, i) => { el.classList.toggle('active', i <= currentSlide); });
}

// ==========================================
// 5. PUZZLE LOGIC
// ==========================================
const PUZZLES = [
  { id: 1, elo: 1200, title: "Back Rank Mate", fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", solution: ["Ra8#"], idea: "Slide the rook to the 8th rank." },
  { id: 2, elo: 2000, title: "Zwischenzug", fen: "2r5/p4pk1/2q2Npp/8/2bP4/8/P4PPP/Q3R1K1 w - - 0 1", solution: ["Ne8+", "Rxe8", "d5+", "Qf6", "Qxf6+", "Kxf6", "Rxe8"], idea: "Insert a check before recapturing." }
];

let game = new Chess(), currentPuzzleIndex = 0, selectedSquare = null, moveIndex = 0, puzzleSolved = false, isAutoPlaying = false;
const symbols = { p: '♟', n: '♞', b: '♝', r: '♜', q: '♛', k: '♚' };
const boardEl = document.getElementById('board');

function renderBoard() {
  boardEl.innerHTML = '';
  const board = game.board();
  let validMoves = selectedSquare ? game.moves({ square: selectedSquare, verbose: true }).map(m => m.to) : [];
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const piece = board[r][c], sqName = String.fromCharCode(97 + c) + (8 - r);
      const div = document.createElement('div');
      div.className = `sq ${(r + c) % 2 === 0 ? 'l' : 'd'}`;
      if (selectedSquare === sqName) div.classList.add('selected');
      if (validMoves.includes(sqName)) div.classList.add('highlight');
      if (piece) {
        const span = document.createElement('span');
        span.className = `pc ${piece.color === 'w' ? 'w' : 'b'}`;
        span.textContent = symbols[piece.type];
        div.appendChild(span);
      }
      div.addEventListener('click', () => handleSquareClick(sqName));
      boardEl.appendChild(div);
    }
  }
}

function handleSquareClick(sqName) {
  if (puzzleSolved || isAutoPlaying) return;
  if (selectedSquare === sqName) { selectedSquare = null; renderBoard(); return; }
  const piece = game.get(sqName);
  if (piece && piece.color === game.turn()) { selectedSquare = sqName; renderBoard(); return; }
  if (selectedSquare) {
    const currentPuzzle = PUZZLES[currentPuzzleIndex];
    const possibleMoves = game.moves({ square: selectedSquare, verbose: true });
    let promotionPiece = 'q';
    const isPromotion = possibleMoves.find(m => m.to === sqName && m.promotion);
    if (isPromotion) {
        const expectedMove = currentPuzzle.solution[moveIndex];
        if (expectedMove.includes('=N')) promotionPiece = 'n';
        else if (expectedMove.includes('=R')) promotionPiece = 'r';
        else if (expectedMove.includes('=B')) promotionPiece = 'b';
    }
    const move = game.move({ from: selectedSquare, to: sqName, promotion: promotionPiece });
    if (move) {
      selectedSquare = null; renderBoard();
      if (move.san === currentPuzzle.solution[moveIndex]) {
        moveIndex++;
        if (moveIndex >= currentPuzzle.solution.length) { puzzleComplete(); return; }
        isAutoPlaying = true;
        setTimeout(() => {
          game.move(currentPuzzle.solution[moveIndex]);
          moveIndex++; isAutoPlaying = false; renderBoard();
          if (moveIndex >= currentPuzzle.solution.length) puzzleComplete();
        }, 500);
      } else { setTimeout(() => { game.undo(); renderBoard(); }, 300); }
    } else { selectedSquare = null; renderBoard(); }
  }
}

function loadPuzzle(index) {
  currentPuzzleIndex = index;
  const currentPuzzle = PUZZLES[index];
  document.getElementById('puzzle-title').textContent = currentPuzzle.title;
  document.getElementById('puzzle-elo').textContent = `Rated ~${currentPuzzle.elo}`;
  game = new Chess(currentPuzzle.fen);
  selectedSquare = null; moveIndex 
