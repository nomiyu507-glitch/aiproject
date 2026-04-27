const MODEL_URL = "https://teachablemachine.withgoogle.com/models/1LNSCIu3w/";
const CLASSIFIER_MODEL_PATH = MODEL_URL + "model.json";
const CONFIDENCE_THRESHOLD = 0.75;
const CRYING_RAIN_THRESHOLD = 0.7;
const STABLE_FRAMES_REQUIRED = 3;
const ACTION_COOLDOWN_MS = 700;
const RAIN_DURATION_MS = 3000;
const FLOWER_GROW_DURATION_MS = 5000;
const RAIN_TRIGGER_COOLDOWN_MS = 1400;
const UI_FONT_FAMILY = "RobotoSlab";
const UI_FONT_PATH = "./RobotoSlab-VariableFont_wght.ttf";

// Persistent global state
let sharedResources = 0;
let resourceCount = 0;
let currentView = "menu";
let classifier = null;
let classifierReady = false;
let classifierInitPromise = null;
let classifierStarted = false;
let currentPrediction = { label: "-", confidence: 0 };
let laughStableFrames = 0;
let cryingStableFrames = 0;
let lastLaughActionAt = 0;
let lastCryActionAt = 0;
let lastRainTriggerAt = 0;

let bloomingFlowers = [];
let rainDrops = [];
let rainEvents = [];
let splashRipples = [];
let lastFlowerId = 0;
let appSketch = null;
let appCanvas = null;
let uiCanvasFont = null;
let menuTitleAnim = null;
let menuTitleReady = false;

// Pixi menu effect (initialized once)
let pixiApp = null;
let pixiParticles = [];
let pixiContainer = null;
let pixiUpdateAttached = false;
let laughMicActiveUntil = 0;
let laughMicWaveLevel = 0;
let laughMicWaveTarget = 0;
let cryMicActiveUntil = 0;
let cryMicWaveLevel = 0;
let cryMicWaveTarget = 0;

const viewStateToId = {
  menu: "main-menu",
  laughing: "laughing-view",
  crying: "crying-view",
};

const idToViewState = {
  "main-menu": "menu",
  "laughing-view": "laughing",
  "crying-view": "crying",
};

function normalizeViewName(viewName) {
  if (viewName === "main-menu") return "menu";
  if (viewName === "laughing-view") return "laughing";
  if (viewName === "crying-view") return "crying";
  return viewName;
}

function applyViewVisibility(viewState) {
  document.body.setAttribute("data-current-view", viewState);
  Object.entries(viewStateToId).forEach(([state, id]) => {
    const el = document.getElementById(id);
    if (!el) return;
    const isTarget = state === viewState;
    el.classList.toggle("active", isTarget);
    if (isTarget) {
      el.style.display = state === "menu" ? "flex" : "block";
    } else {
      el.style.display = "none";
    }
  });

  const resourceDisplay = document.getElementById("resource-display");
  if (resourceDisplay) {
    resourceDisplay.style.display = viewState === "menu" ? "none" : "block";
  }
}

function updateResourceDisplay() {
  const meter = document.getElementById("resource-display");
  const fill = document.getElementById("energy-fill");
  if (!meter || !fill) return;
  const normalized = Math.max(0, Math.min(10, sharedResources));
  const percent = (normalized / 10) * 100;
  fill.style.width = `${percent}%`;
  const track = meter.querySelector(".energy-track");
  if (track) track.setAttribute("aria-valuenow", String(normalized));
}

function updateStatusTexts() {
  const predLabel = currentPrediction.label || "-";
  const predConf = (currentPrediction.confidence || 0).toFixed(2);
  const modelState = classifierReady ? "Mic: connected" : "Mic: connecting...";

  document.getElementById("laugh-status").textContent =
    `${modelState} | Detect 'laugh' > ${CONFIDENCE_THRESHOLD.toFixed(2)} (${STABLE_FRAMES_REQUIRED} frames) | Last: ${predLabel} (${predConf})`;
  document.getElementById("cry-status").textContent = "";
}

function updateMicIndicator(indicatorId, isListening) {
  const micEl = document.getElementById(indicatorId);
  if (!micEl) return;
  micEl.classList.toggle("is-listening", isListening);
}

function updateMicWaves(indicatorId, level) {
  const micEl = document.getElementById(indicatorId);
  if (!micEl) return;
  const bars = micEl.querySelectorAll(".cry-mic-wave-bar");
  if (!bars.length) return;

  const now = performance.now() * 0.01;
  bars.forEach((bar, index) => {
    const phase = now + index * 0.9;
    const ripple = (Math.sin(phase) + 1) * 0.5;
    const base = 0.35 + ripple * 0.5;
    const amp = 0.2 + level * 1.25;
    const scaleY = Math.max(0.25, Math.min(1.75, base * amp));
    const opacity = Math.max(0.28, Math.min(1, 0.35 + level * 0.65));
    bar.style.transform = `scaleY(${scaleY.toFixed(3)})`;
    bar.style.opacity = opacity.toFixed(3);
  });
}

function playMenuTitleHandwrite() {
  const titleHost = document.getElementById("emotigarden-title");
  if (!titleHost || currentView !== "menu") return;
  const svg = titleHost.querySelector(".title-handwrite-svg");
  if (!svg) return;
  svg.classList.remove("title-handwrite-play");
  // Force reflow so CSS animation can restart each time menu opens.
  void svg.getBoundingClientRect();
  svg.classList.add("title-handwrite-play");
}

function normalizeLabel(label) {
  return String(label || "")
    .trim()
    .toLowerCase();
}

function initClassifierOnce() {
  if (classifierInitPromise) return classifierInitPromise;

  if (window.location.protocol === "file:") {
    const message = "Please run via http://localhost (not file://) to enable microphone/audio model.";
    document.getElementById("laugh-status").textContent = message;
    document.getElementById("cry-status").textContent = "";
    return Promise.reject(new Error("Audio worklet is blocked under file:// protocol."));
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let hasAudioWorklet = false;
  if (AudioCtx) {
    try {
      const testCtx = new AudioCtx();
      hasAudioWorklet =
        !!testCtx.audioWorklet &&
        typeof testCtx.audioWorklet.addModule === "function";
      if (typeof testCtx.close === "function") testCtx.close();
    } catch (_error) {
      hasAudioWorklet = false;
    }
  }

  if (!hasAudioWorklet) {
    const message =
      "Audio model is unavailable in this browser/context. Try latest Chrome/Edge, allow microphone, and open via http://localhost.";
    document.getElementById("laugh-status").textContent = message;
    document.getElementById("cry-status").textContent = "";
    return Promise.reject(new Error("AudioWorklet API is unavailable in this browser."));
  }

  classifierInitPromise = new Promise((resolve, reject) => {
    if (!window.ml5) {
      reject(new Error("ml5 failed to load."));
      return;
    }

    try {
      classifier = ml5.soundClassifier(
        CLASSIFIER_MODEL_PATH,
        { probabilityThreshold: 0 },
        () => {
          classifierReady = true;
          updateStatusTexts();
          startClassificationStream();
          resolve();
        }
      );
    } catch (error) {
      reject(error);
    }
  }).catch((error) => {
    classifierInitPromise = null;
    classifierReady = false;
    console.error("Classifier init failed:", error);
    document.getElementById("laugh-status").textContent =
      "Microphone permission needed. Click module again after allowing mic.";
    document.getElementById("cry-status").textContent = "";
    throw error;
  });

  return classifierInitPromise;
}

function startClassificationStream() {
  if (!classifier || classifierStarted) return;

  if (typeof classifier.classify === "function") {
    classifier.classify(handleClassification);
    classifierStarted = true;
    return;
  }

  if (typeof classifier.classifyStart === "function") {
    classifier.classifyStart(handleClassification);
    classifierStarted = true;
    return;
  }

  throw new Error("Unsupported ml5 sound classifier API: missing classify/classifyStart.");
}

function handleClassification(error, results) {
  if (error || !results || !results.length) return;

  const top = results[0];
  const label = normalizeLabel(top.label);
  const confidence = Number(top.confidence || 0);
  currentPrediction = { label, confidence };
  updateStatusTexts();

  if (currentView === "laughing") {
    const matched = label.includes("laugh") && confidence > CONFIDENCE_THRESHOLD;
    const soundDetected = !label.includes("background") && confidence > 0.45;
    const nonBackground = results
      .map((r) => ({
        label: normalizeLabel(r.label),
        confidence: Number(r.confidence || 0),
      }))
      .filter((r) => !r.label.includes("background"));
    const strongest = nonBackground.reduce(
      (maxVal, r) => Math.max(maxVal, r.confidence),
      0
    );
    laughMicWaveTarget = Math.max(0, Math.min(1, strongest));
    laughStableFrames = matched ? laughStableFrames + 1 : 0;
    if (soundDetected) {
      laughMicActiveUntil = Date.now() + 450;
      updateMicIndicator("laugh-mic-indicator", true);
    } else if (Date.now() > laughMicActiveUntil) {
      updateMicIndicator("laugh-mic-indicator", false);
    }

    if (
      matched &&
      laughStableFrames >= STABLE_FRAMES_REQUIRED &&
      Date.now() - lastLaughActionAt > ACTION_COOLDOWN_MS
    ) {
      sharedResources += 1;
      resourceCount += 1;
      lastLaughActionAt = Date.now();
      laughStableFrames = 0;
      updateResourceDisplay();
    }
  } else {
    laughStableFrames = 0;
    updateMicIndicator("laugh-mic-indicator", false);
    laughMicWaveTarget = 0;
  }

  if (currentView === "crying") {
    const matched = label.includes("crying") && confidence > CRYING_RAIN_THRESHOLD;
    const soundDetected = !label.includes("background") && confidence > 0.45;
    const nonBackground = results
      .map((r) => ({
        label: normalizeLabel(r.label),
        confidence: Number(r.confidence || 0),
      }))
      .filter((r) => !r.label.includes("background"));
    const strongest = nonBackground.reduce(
      (maxVal, r) => Math.max(maxVal, r.confidence),
      0
    );
    cryMicWaveTarget = Math.max(0, Math.min(1, strongest));
    cryingStableFrames = matched ? cryingStableFrames + 1 : 0;
    if (soundDetected) {
      cryMicActiveUntil = Date.now() + 450;
      updateMicIndicator("cry-mic-indicator", true);
    } else if (Date.now() > cryMicActiveUntil) {
      updateMicIndicator("cry-mic-indicator", false);
    }

    if (matched && Date.now() - lastRainTriggerAt > RAIN_TRIGGER_COOLDOWN_MS) {
      const canBloom = sharedResources > 0;
      if (canBloom) {
        sharedResources -= 1;
        resourceCount = Math.max(0, sharedResources);
        updateResourceDisplay();
      }
      triggerRainAndFlowerCycle(canBloom);
      lastRainTriggerAt = Date.now();
    }

    if (
      matched &&
      cryingStableFrames >= STABLE_FRAMES_REQUIRED &&
      Date.now() - lastCryActionAt > ACTION_COOLDOWN_MS
    ) {
      lastCryActionAt = Date.now();
      cryingStableFrames = 0;
    }
  } else {
    cryingStableFrames = 0;
    updateMicIndicator("cry-mic-indicator", false);
    cryMicWaveTarget = 0;
  }
}

function growFlower(groundYRatio = 0.86) {
  const flowerPalette = [
    [122, 91, 255],   // violet
    [255, 168, 122],  // peach
    [255, 182, 193],  // light pink
    [255, 230, 160],  // light yellow
    [255, 211, 229],  // pastel pink
    [255, 244, 179],  // pastel yellow
    [112, 208, 151],  // mint green
    [108, 182, 255],  // sky blue
    [210, 128, 255],  // lavender
  ];
  let color = flowerPalette[Math.floor(Math.random() * flowerPalette.length)];
  const recentColors = bloomingFlowers
    .slice(-2)
    .map((f) => (Array.isArray(f.color) ? f.color.join(",") : ""));
  let guard = 0;
  while (
    recentColors.length === 2 &&
    recentColors[0] === recentColors[1] &&
    recentColors[0] === color.join(",") &&
    guard < 10
  ) {
    color = flowerPalette[Math.floor(Math.random() * flowerPalette.length)];
    guard += 1;
  }

  lastFlowerId += 1;
  bloomingFlowers.push({
    id: lastFlowerId,
    x: Math.random() * 0.72 + 0.14,
    y: groundYRatio,
    size: Math.random() * 18 + 24,
    createdAt: Date.now(),
    growDuration: FLOWER_GROW_DURATION_MS,
    color,
  });
}

function triggerRainAndFlowerCycle(canBloom = true) {
  const now = Date.now();
  rainEvents.push({
    startAt: now,
    endAt: now + RAIN_DURATION_MS,
    flowerSpawned: false,
    canBloom,
  });
}

function drawCanvasUiText(p, text, x, y, size, color = "rgba(30, 58, 138, 0.9)", align = "center") {
  const ctx = p.drawingContext;
  ctx.save();
  ctx.font = `700 ${size}px "${UI_FONT_FAMILY}", "Times New Roman", serif`;
  ctx.fillStyle = color;
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y);
  ctx.restore();
}

function initEmotigardenTitle() {
  if (menuTitleReady) return;
  const host = document.getElementById("emotigarden-title");
  if (!host) return;
  host.innerHTML = `
    <svg class="title-handwrite-svg" viewBox="0 0 960 220" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <text class="title-handwrite-fill" x="50%" y="58%" text-anchor="middle" dominant-baseline="middle">Emogarden</text>
      <text class="title-handwrite-stroke" x="50%" y="58%" text-anchor="middle" dominant-baseline="middle">Emogarden</text>
    </svg>
  `;
  menuTitleReady = true;
  playMenuTitleHandwrite();
}

function setupMainCanvas() {
  if (appSketch) return;

  appSketch = new p5((p) => {
    p.setup = () => {
      const host = document.getElementById("laugh-canvas-container");
      const w = host?.clientWidth || 300;
      const h = host?.clientHeight || 200;
      appCanvas = p.createCanvas(w, h);
      appCanvas.parent(host);
      p.loadFont(
        UI_FONT_PATH,
        (loadedFont) => {
          uiCanvasFont = loadedFont;
        },
        (error) => {
          console.warn("Failed to load UI canvas font:", error);
        }
      );
      p.noStroke();
      p.textAlign(p.CENTER, p.CENTER);
    };

    p.draw = () => {
      if (currentView === "menu") return;

      if (currentView === "laughing") {
        drawLaughingView(p);
      } else if (currentView === "crying") {
        drawCryingView(p);
      }
    };

    p.windowResized = () => {
      resizeAndAttachCanvas();
    };
  });
}

function drawLaughingView(p) {
  laughMicWaveLevel += (laughMicWaveTarget - laughMicWaveLevel) * 0.2;
  updateMicWaves("laugh-mic-indicator", laughMicWaveLevel);
  p.background(255, 247, 236, 235);
  resourceCount = Math.max(resourceCount, sharedResources);

  const cloudX = p.width * 0.5;
  const cloudY = p.height * 0.46;
  const cloudScale = Math.min(2.15, 0.9 + resourceCount * 0.085);
  const toneT = p.constrain(resourceCount / 10, 0, 1);

  const cWhite = p.color(255, 255, 255, 230);
  const cDark = p.color(34, 42, 64, 240);
  const cloudColor = p.lerpColor(cWhite, cDark, toneT);

  p.noStroke();
  p.fill(cloudColor);
  p.ellipse(cloudX - 70 * cloudScale, cloudY + 10 * cloudScale, 120 * cloudScale, 78 * cloudScale);
  p.ellipse(cloudX - 12 * cloudScale, cloudY - 18 * cloudScale, 145 * cloudScale, 94 * cloudScale);
  p.ellipse(cloudX + 72 * cloudScale, cloudY + 12 * cloudScale, 126 * cloudScale, 84 * cloudScale);
  p.ellipse(cloudX + 6 * cloudScale, cloudY + 24 * cloudScale, 280 * cloudScale, 90 * cloudScale);

  const chargeCount = 14 + Math.min(20, resourceCount);
  const baseRadius = 145 * cloudScale;
  const speed = 0.012 + resourceCount * 0.0028;
  for (let i = 0; i < chargeCount; i++) {
    const orbit = baseRadius + (i % 4) * 12;
    const angle = p.frameCount * speed + (i / chargeCount) * Math.PI * 2;
    const px = cloudX + Math.cos(angle) * orbit;
    const py = cloudY + Math.sin(angle * 1.22) * (orbit * 0.45);
    const glow = 150 + Math.sin(angle * 2) * 70;
    p.fill(126, 189, 255, glow);
    p.circle(px, py, 3.2 + (i % 3));
  }

}

function drawCryingView(p) {
  const groundY = p.height * 0.86;
  const now = Date.now();
  cryMicWaveLevel += (cryMicWaveTarget - cryMicWaveLevel) * 0.2;
  updateMicWaves("cry-mic-indicator", cryMicWaveLevel);

  p.background(237, 245, 255, 235);

  // Draw ground area.
  p.noStroke();
  p.fill(195, 227, 178, 220);
  p.rect(0, groundY, p.width, p.height - groundY);
  p.fill(166, 210, 152, 160);
  p.rect(0, groundY - 8, p.width, 10);

  // Emit rain while event is active, and spawn flower when 3s rain ends.
  for (const evt of rainEvents) {
    if (now <= evt.endAt) {
      for (let i = 0; i < 5; i++) {
        rainDrops.push({
          x: Math.random() * p.width,
          y: -8 - Math.random() * 80,
          vy: 5 + Math.random() * 4,
          len: 10 + Math.random() * 12,
          alpha: 120 + Math.random() * 120,
        });
      }
    } else if (!evt.flowerSpawned) {
      if (evt.canBloom) {
        const clusterCount = 1 + Math.floor(Math.random() * 3); // 1~3 flowers
        for (let i = 0; i < clusterCount; i++) {
          growFlower(groundY / p.height);
        }
      }
      evt.flowerSpawned = true;
    }
  }
  rainEvents = rainEvents.filter((evt) => now <= evt.endAt || !evt.flowerSpawned);

  // Update rain drops and let them hit the ground.
  for (const drop of rainDrops) {
    drop.y += drop.vy;
    p.stroke(107, 160, 255, drop.alpha);
    p.strokeWeight(2);
    p.line(drop.x, drop.y, drop.x, drop.y + drop.len);
  }
  const remainingDrops = [];
  for (const drop of rainDrops) {
    if (drop.y < groundY) {
      remainingDrops.push(drop);
      continue;
    }

    // Spawn a subtle ripple when the raindrop hits ground.
    splashRipples.push({
      x: drop.x + (Math.random() - 0.5) * 6,
      y: groundY + 1,
      radius: 2 + Math.random() * 2,
      maxRadius: 22 + Math.random() * 18,
      alpha: 150 + Math.random() * 60,
      growSpeed: 0.9 + Math.random() * 0.9,
      fadeSpeed: 3.5 + Math.random() * 1.8,
    });
  }
  rainDrops = remainingDrops;

  // Draw and update splash ripples.
  p.noFill();
  for (const ripple of splashRipples) {
    ripple.radius += ripple.growSpeed;
    ripple.alpha -= ripple.fadeSpeed;
    p.stroke(125, 177, 255, Math.max(0, ripple.alpha));
    p.strokeWeight(1.6);
    p.ellipse(ripple.x, ripple.y, ripple.radius * 2.2, ripple.radius * 0.75);
  }
  splashRipples = splashRipples.filter(
    (ripple) => ripple.alpha > 0 && ripple.radius < ripple.maxRadius
  );

  // Bloom flowers with smooth scale over 5 seconds.
  p.noStroke();
  for (const flower of bloomingFlowers) {
    const elapsed = now - flower.createdAt;
    const growProgress = p.constrain(elapsed / flower.growDuration, 0, 1);
    const smoothScale = p.lerp(0, 1, growProgress);
    const x = flower.x * p.width;
    const y = flower.y * p.height;

    p.push();
    p.translate(x, y);
    p.scale(smoothScale); // Required smooth blossom growth.
    p.fill(flower.color[0], flower.color[1], flower.color[2], 210);
    for (let i = 0; i < 6; i++) {
      const angle = (i / 6) * Math.PI * 2;
      p.circle(Math.cos(angle) * flower.size * 0.55, Math.sin(angle) * flower.size * 0.55, flower.size * 0.62);
    }
    p.fill(255, 255, 255, 220);
    p.circle(0, 0, flower.size * 0.48);
    p.pop();
  }

  // Keep flower list bounded.
  if (bloomingFlowers.length > 28) {
    bloomingFlowers = bloomingFlowers.slice(-28);
  }
}

function resizeAndAttachCanvas() {
  if (!appSketch || !appCanvas) return;
  if (currentView === "menu") {
    appCanvas.style("display", "none");
    return;
  }

  const host =
    currentView === "crying"
      ? document.getElementById("cry-canvas-container")
      : document.getElementById("laugh-canvas-container");

  if (!host) return;

  appCanvas.parent(host);
  appCanvas.style("display", "block");
  const width = Math.max(host.clientWidth || 0, 20);
  const height = Math.max(host.clientHeight || 0, 20);
  appSketch.resizeCanvas(width, height);
}

function createCircleTexture(radius, color, alpha) {
  const g = new PIXI.Graphics();
  g.beginFill(color, alpha);
  g.drawCircle(radius, radius, radius);
  g.endFill();
  return pixiApp.renderer.generateTexture(g);
}

function initPixiMenuBackground() {
  if (pixiApp || !window.PIXI) return;

  pixiApp = new PIXI.Application({
    width: window.innerWidth,
    height: window.innerHeight,
    antialias: true,
    autoDensity: true,
    resolution: window.devicePixelRatio || 1,
    backgroundAlpha: 0,
  });

  pixiApp.view.classList.add("pixi-menu-layer");
  pixiApp.view.style.pointerEvents = "none";
  pixiApp.view.style.display = "none";
  document.body.prepend(pixiApp.view);

  pixiContainer = new PIXI.ParticleContainer(380, {
    position: true,
    scale: true,
    tint: true,
    alpha: true,
  });
  pixiApp.stage.addChild(pixiContainer);

  // Use neutral white texture, then tint per-group for stable color separation.
  const baseTextures = [
    createCircleTexture(3, 0xffffff, 0.82),
    createCircleTexture(2, 0xffffff, 0.9),
    createCircleTexture(3, 0xffffff, 0.72),
  ];
  const bluePalette = [0x8fb9ff, 0xbcd8ff, 0x7ea8ff];
  const warmPalette = [0xffb36f, 0xffc995, 0xffa45c];

  for (let i = 0; i < 360; i++) {
    const isBlue = i < 180;
    const sprite = new PIXI.Sprite(baseTextures[i % baseTextures.length]);
    sprite.anchor.set(0.5);
    sprite.x = (isBlue ? 0.26 : 0.74) * pixiApp.screen.width + (Math.random() - 0.5) * 160;
    sprite.y = (isBlue ? 0.72 : 0.36) * pixiApp.screen.height + (Math.random() - 0.5) * 160;
    const scale = 0.25 + Math.random() * 0.85;
    sprite.scale.set(scale);
    sprite.alpha = isBlue ? 0.32 + Math.random() * 0.45 : 0.38 + Math.random() * 0.5;
    sprite.tint = isBlue
      ? bluePalette[i % bluePalette.length]
      : warmPalette[i % warmPalette.length];
    sprite.blendMode = PIXI.BLEND_MODES.SCREEN;
    pixiContainer.addChild(sprite);

    pixiParticles.push({
      sprite,
      group: isBlue ? "blue" : "warm",
      seed: Math.random() * 1000,
      drift: 0.15 + Math.random() * 0.5,
      orbitRadius: 40 + Math.random() * 140,
    });
  }

  pixiApp.stop();
}

function flowNoise(x, y, t) {
  const a = Math.sin(x * 0.003 + y * 0.002 + t * 0.0012);
  const b = Math.cos(x * 0.0016 - y * 0.0028 + t * 0.0009);
  const c = Math.sin((x + y) * 0.0014 + t * 0.0015);
  return (a + b + c) / 3;
}

function getMenuParticleAnchors() {
  const laughBtn = document.querySelector("#main-menu .menu-item:nth-child(1)");
  const cryBtn = document.querySelector("#main-menu .menu-item:nth-child(2)");

  const defaultBlue = { x: window.innerWidth * 0.26, y: window.innerHeight * 0.72 };
  const defaultWarm = { x: window.innerWidth * 0.74, y: window.innerHeight * 0.36 };

  if (!laughBtn || !cryBtn) {
    return { blue: defaultBlue, warm: defaultWarm };
  }

  const cryRect = cryBtn.getBoundingClientRect();
  const laughRect = laughBtn.getBoundingClientRect();

  return {
    blue: {
      x: cryRect.left + cryRect.width * 0.5,
      y: cryRect.top + cryRect.height * 0.5,
    },
    warm: {
      x: laughRect.left + laughRect.width * 0.5,
      y: laughRect.top + laughRect.height * 0.5,
    },
  };
}

function updatePixiParticles(delta) {
  if (!pixiApp || currentView !== "menu") return;

  const t = performance.now();
  const w = pixiApp.screen.width;
  const h = pixiApp.screen.height;
  const anchors = getMenuParticleAnchors();

  for (const p of pixiParticles) {
    const anchor = p.group === "blue" ? anchors.blue : anchors.warm;
    const n = flowNoise(p.sprite.x + p.seed * 10, p.sprite.y - p.seed * 13, t + p.seed * 1000);
    const angle = n * Math.PI * 2.2;
    const speed = p.drift * delta * 0.9;
    const swirlAngle = t * 0.00045 + p.seed;
    const targetX = anchor.x + Math.cos(swirlAngle) * p.orbitRadius;
    const targetY = anchor.y + Math.sin(swirlAngle * 1.17) * p.orbitRadius * 0.62;

    p.sprite.x += (targetX - p.sprite.x) * 0.025 + Math.cos(angle) * speed;
    p.sprite.y += (targetY - p.sprite.y) * 0.025 + Math.sin(angle) * speed;

    // Soft bounds keep particles in viewport without hard wrapping jumps.
    p.sprite.x = Math.min(w + 20, Math.max(-20, p.sprite.x));
    p.sprite.y = Math.min(h + 20, Math.max(-20, p.sprite.y));
  }
}

function startPixiMenuEffect() {
  if (!pixiApp) initPixiMenuBackground();
  if (!pixiApp) return;

  pixiApp.view.style.display = "block";
  if (!pixiUpdateAttached) {
    pixiApp.ticker.add(updatePixiParticles);
    pixiUpdateAttached = true;
  }
  pixiApp.start();
}

function stopPixiMenuEffect() {
  if (!pixiApp) return;
  if (pixiUpdateAttached) {
    pixiApp.ticker.remove(updatePixiParticles);
    pixiUpdateAttached = false;
  }
  pixiApp.stop();
  pixiApp.view.style.display = "none";
}

// Navigation & View switching
async function changeView(viewName) {
  const normalized = normalizeViewName(viewName);
  const target = normalized === "laughing" || normalized === "crying" ? normalized : "menu";
  currentView = target;

  applyViewVisibility(target);
  updateStatusTexts();

  if (target === "menu") {
    startPixiMenuEffect();
    playMenuTitleHandwrite();
    laughMicWaveTarget = 0;
    laughMicWaveLevel = 0;
    updateMicWaves("laugh-mic-indicator", 0);
    updateMicIndicator("laugh-mic-indicator", false);
    cryMicWaveTarget = 0;
    cryMicWaveLevel = 0;
    updateMicWaves("cry-mic-indicator", 0);
    updateMicIndicator("cry-mic-indicator", false);
  } else {
    stopPixiMenuEffect();
    resizeAndAttachCanvas();
    if (target !== "crying") {
      updateMicIndicator("cry-mic-indicator", false);
      cryMicWaveTarget = 0;
      cryMicWaveLevel = 0;
      updateMicWaves("cry-mic-indicator", 0);
    }
    if (target !== "laughing") {
      updateMicIndicator("laugh-mic-indicator", false);
      laughMicWaveTarget = 0;
      laughMicWaveLevel = 0;
      updateMicWaves("laugh-mic-indicator", 0);
    }
    if (target === "laughing") {
      resourceCount = Math.max(resourceCount, sharedResources);
    }
    try {
      await initClassifierOnce();
    } catch (_error) {
      // Handled in initClassifierOnce status text.
    }
  }
}

window.changeView = changeView;

window.addEventListener("resize", () => {
  resizeAndAttachCanvas();
  if (pixiApp) pixiApp.renderer.resize(window.innerWidth, window.innerHeight);
});

// Fallback listeners in addition to inline onclick.
document.querySelectorAll("[onclick*=\"changeView('laughing')\"]").forEach((btn) => {
  btn.addEventListener("click", () => changeView("laughing"));
});
document.querySelectorAll("[onclick*=\"changeView('crying')\"]").forEach((btn) => {
  btn.addEventListener("click", () => changeView("crying"));
});
document.querySelectorAll("[onclick*=\"changeView('main-menu')\"]").forEach((btn) => {
  btn.addEventListener("click", () => changeView("menu"));
});

updateResourceDisplay();
updateStatusTexts();
setupMainCanvas();
initPixiMenuBackground();
initEmotigardenTitle();
changeView("menu");
