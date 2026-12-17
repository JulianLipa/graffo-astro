// Prototipo markerless: marcar 4 puntos sobre una superficie, seguirlos y pintar.
import { PlaneTracker, applyHomography, isConvex, area } from "./tracker.js";
import { Painting, PerspectiveView } from "./paint.js";

const OPENCV_URL =
  "https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
const MAX_SIDE = 640; // resolución de análisis
const GRID_STEPS = 4;

const video = document.getElementById("camera");
const overlay = document.getElementById("overlay");
const view = overlay.getContext("2d");
const statusEl = document.getElementById("status");
const mainButton = document.getElementById("mainButton");
const undoButton = document.getElementById("undoButton");
const restartButton = document.getElementById("restartButton");
const guideButton = document.getElementById("guideButton");
const paintControls = document.getElementById("paintControls");
const aimMark = document.getElementById("aim");
const drawButton = document.getElementById("drawButton");
const colorPicker = document.getElementById("colorPicker");
const brushSelector = document.getElementById("brushSelector");
const saved = document.getElementById("saved");
const savedPreview = document.getElementById("savedPreview");
const downloadLink = document.getElementById("downloadLink");

const painting = new Painting();
const paintView = new PerspectiveView(document.getElementById("paintLayer"));

// Canvas donde se copia cada cuadro de la cámara para analizarlo
const frame = document.createElement("canvas");
const frameContext = frame.getContext("2d", { willReadFrequently: true });
// Foto congelada sobre la que se marcan las esquinas
const still = document.createElement("canvas");
// La misma foto en la resolución completa de la cámara: es el fondo al guardar
const photo = document.createElement("canvas");
// Canvas para componer la imagen guardada
const exportLayer = document.createElement("canvas");
let exportView = null;

let cv = null;
let tracker = null;
let mode = "loading"; // loading | live | marking | tracking
let corners = [];
let dragging = -1;
let shownQuad = null;
let result = null;
let showGuide = false;
let isPainting = false;
let lastVideoTime = -1;
let frameMs = 0;

// ===== Carga =====
function loadOpenCv() {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = OPENCV_URL;
    script.async = true;
    script.onerror = () => reject(new Error("No se pudo descargar OpenCV.js"));
    script.onload = () => {
      const module = window.cv;
      if (module.Mat) return resolve({ cv: module });
      const ready = (m) => {
        // El módulo es "thenable": si no se quita, la promesa se cicla
        delete m.then;
        resolve({ cv: m });
      };
      if (typeof module.then === "function") module.then(ready);
      else module.onRuntimeInitialized = () => ready(module);
    };
    document.head.appendChild(script);
  });
}

async function startCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error("La cámara necesita HTTPS (o localhost)");
  }
  video.srcObject = await navigator.mediaDevices.getUserMedia({
    audio: false,
    // Se pide más resolución para la foto; el análisis la reduce a MAX_SIDE
    video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 960 } },
  });
  await video.play();
}

async function start() {
  setStatus("Pidiendo la cámara…");
  try {
    await startCamera();
    setStatus("Cargando el detector (pesa varios MB)…");
    ({ cv } = await loadOpenCv());
    tracker = new PlaneTracker(cv);
    setMode("live");
  } catch (error) {
    console.error(error);
    setStatus(`Error: ${error.message || error.name}`);
  }
}

// ===== Estados =====
function setStatus(text) {
  if (statusEl.textContent !== text) statusEl.textContent = text;
}

function setMode(next) {
  mode = next;
  mainButton.hidden = next === "tracking" || next === "loading";
  undoButton.hidden = next !== "marking";
  restartButton.hidden = next !== "marking";
  paintControls.hidden = next !== "tracking";
  aimMark.hidden = next !== "tracking";
  stopPainting();

  if (next === "live") {
    corners = [];
    shownQuad = null;
    result = null;
    tracker.reset();
    mainButton.textContent = "Congelar";
    mainButton.disabled = false;
    setStatus("Apuntá de frente a una superficie con detalles");
  }
  if (next === "marking") {
    mainButton.textContent = "Listo";
    updateMarking();
  }
}

function updateMarking() {
  const complete = corners.length === 4;
  const sorted = complete ? sortCorners(corners) : null;
  const valid = complete && isConvex(sorted) && area(sorted) > 2000;
  mainButton.disabled = !valid;
  undoButton.disabled = corners.length === 0;
  if (!complete) setStatus(`Tocá las esquinas del lienzo (${corners.length}/4)`);
  else if (!valid) setStatus("Esa forma no sirve: arrastrá las esquinas");
  else setStatus("Ajustá las esquinas y tocá Listo");
}

/**
 * Ordena las esquinas alrededor del centro (se pueden marcar en cualquier orden)
 * y empieza por la de arriba a la izquierda: TL, TR, BR, BL.
 */
function sortCorners(points) {
  const cx = points.reduce((s, p) => s + p.x, 0) / points.length;
  const cy = points.reduce((s, p) => s + p.y, 0) / points.length;
  const around = [...points].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  const first = around.reduce((best, p, i) => (p.x + p.y < around[best].x + around[best].y ? i : best), 0);
  return [...around.slice(first), ...around.slice(0, first)];
}

// ===== Cuadros y coordenadas =====
function grabFrame() {
  const scale = Math.min(1, MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
  const width = Math.round(video.videoWidth * scale);
  const height = Math.round(video.videoHeight * scale);
  if (frame.width !== width || frame.height !== height) {
    frame.width = width;
    frame.height = height;
  }
  frameContext.drawImage(video, 0, 0, width, height);
}

function toGray(canvas) {
  const context = canvas.getContext("2d");
  const rgba = cv.matFromImageData(context.getImageData(0, 0, canvas.width, canvas.height));
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  return gray;
}

/** Misma transformación que object-fit: cover, de píxeles del cuadro a pantalla. */
function coverTransform() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const scale = Math.max(width / frame.width, height / frame.height);
  return { scale, x: (width - frame.width * scale) / 2, y: (height - frame.height * scale) / 2 };
}

const toScreen = (p, t) => ({ x: p.x * t.scale + t.x, y: p.y * t.scale + t.y });
const toFrame = (p, t) => ({ x: (p.x - t.x) / t.scale, y: (p.y - t.y) / t.scale });

// ===== Botones y toques =====
mainButton.addEventListener("click", () => {
  if (mode === "live") {
    photo.width = video.videoWidth;
    photo.height = video.videoHeight;
    photo.getContext("2d").drawImage(video, 0, 0);
    grabFrame();
    still.width = frame.width;
    still.height = frame.height;
    still.getContext("2d", { willReadFrequently: true }).drawImage(frame, 0, 0);
    setMode("marking");
  } else if (mode === "marking") {
    const quad = sortCorners(corners);
    const gray = toGray(still);
    const { ok } = tracker.setReference(gray, quad);
    gray.delete();
    if (!ok) {
      setStatus("Poco detalle en esa zona: probá en otra superficie");
      return;
    }
    corners = quad;
    const t = coverTransform();
    painting.setShape(quad.map((p) => toScreen(p, t)));
    setMode("tracking");
  }
});

undoButton.addEventListener("click", () => {
  corners.pop();
  updateMarking();
});

restartButton.addEventListener("click", () => setMode("live"));

// ===== Controles de pintura =====
function stopPainting() {
  isPainting = false;
  painting.end();
  drawButton.classList.remove("active");
}

drawButton.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  drawButton.setPointerCapture(event.pointerId);
  drawButton.classList.add("active");
  isPainting = true;
});
for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
  drawButton.addEventListener(type, stopPainting);
}
// Evita el menú que aparece al mantener apretado
drawButton.addEventListener("contextmenu", (event) => event.preventDefault());

document.getElementById("strokeUndoButton").addEventListener("click", () => painting.undo());
document.getElementById("clearButton").addEventListener("click", () => painting.clear());

document.getElementById("newCanvasButton").addEventListener("click", () => {
  if (painting.strokes.length && !confirm("Se borra la pintura. ¿Marcar un lienzo nuevo?")) return;
  setMode("live");
});

guideButton.addEventListener("click", () => {
  showGuide = !showGuide;
  guideButton.setAttribute("aria-pressed", String(showGuide));
});

/** La foto del lugar con la pintura puesta en las esquinas que se marcaron. */
function composeImage() {
  const scale = photo.width / still.width;
  const quad = tracker.referenceQuad.map((p) => ({ x: p.x * scale, y: p.y * scale }));
  exportView ??= new PerspectiveView(exportLayer);
  exportView.render(painting, quad, photo.width, photo.height, 1);

  const output = document.createElement("canvas");
  output.width = photo.width;
  output.height = photo.height;
  const context = output.getContext("2d");
  context.drawImage(photo, 0, 0);
  context.drawImage(exportLayer, 0, 0);
  return output.toDataURL("image/jpeg", 0.92);
}

document.getElementById("saveButton").addEventListener("click", () => {
  stopPainting();
  const image = composeImage();
  savedPreview.src = image;
  downloadLink.href = image;
  saved.hidden = false;
});
document.getElementById("closeSavedButton").addEventListener("click", () => (saved.hidden = true));

overlay.addEventListener("pointerdown", (event) => {
  if (mode !== "marking") return;
  const t = coverTransform();
  const touch = { x: event.clientX, y: event.clientY };
  dragging = corners.findIndex((c) => {
    const s = toScreen(c, t);
    return Math.hypot(s.x - touch.x, s.y - touch.y) < 36;
  });
  if (dragging < 0 && corners.length < 4) dragging = corners.push(toFrame(touch, t)) - 1;
  if (dragging >= 0) overlay.setPointerCapture(event.pointerId);
  updateMarking();
});

overlay.addEventListener("pointermove", (event) => {
  if (mode !== "marking" || dragging < 0) return;
  corners[dragging] = toFrame({ x: event.clientX, y: event.clientY }, coverTransform());
  updateMarking();
});

for (const type of ["pointerup", "pointercancel"]) {
  overlay.addEventListener(type, () => (dragging = -1));
}

// ===== Seguimiento =====
/** La mira toma el tamaño del trazo que saldría a esta distancia. */
function showAim(mark) {
  const size = mark ? Math.min(240, Math.max(8, mark.screenSize)) : 18;
  aimMark.style.width = aimMark.style.height = `${size}px`;
  aimMark.style.margin = `${-size / 2 - 2}px 0 0 ${-size / 2 - 2}px`;
}

function track() {
  if (video.currentTime === lastVideoTime) return; // todavía no hay cuadro nuevo
  lastVideoTime = video.currentTime;

  const startTime = performance.now();
  grabFrame();
  const gray = toGray(frame);
  result = tracker.update(gray);
  gray.delete();
  frameMs = frameMs * 0.9 + (performance.now() - startTime) * 0.1;

  if (result.state !== "tracking") {
    shownQuad = null;
    painting.end(); // al recuperar empieza un trazo nuevo
    showAim(null);
    setStatus("Buscando la superficie… volvé a apuntar al lienzo");
    return;
  }
  // Suavizado: filtra el temblor sin atrasar los movimientos grandes
  shownQuad = result.quad.map((p, i) => {
    const old = shownQuad?.[i];
    if (!old) return p;
    const a = Math.min(1, Math.max(0.35, Math.hypot(p.x - old.x, p.y - old.y) / 8));
    return { x: old.x + (p.x - old.x) * a, y: old.y + (p.y - old.y) * a };
  });
  const t = coverTransform();
  const center = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  const screenQuad = shownQuad.map((p) => toScreen(p, t));
  const mark = painting.measure(center, screenQuad, brushSelector.value);
  showAim(mark);
  if (isPainting) painting.spray(mark, colorPicker.value, brushSelector.value);
  setStatus(`${isPainting ? "Pintando" : "Mantené 🎨 y mové el celular"} · ${Math.round(frameMs)} ms`);
}

// ===== Dibujo =====
function resizeOverlay() {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.round(window.innerWidth * ratio);
  const height = Math.round(window.innerHeight * ratio);
  if (overlay.width !== width || overlay.height !== height) {
    overlay.width = width;
    overlay.height = height;
  }
  view.setTransform(ratio, 0, 0, ratio, 0, 0);
  view.clearRect(0, 0, window.innerWidth, window.innerHeight);
}

function polygon(points) {
  view.beginPath();
  points.forEach((p, i) => (i ? view.lineTo(p.x, p.y) : view.moveTo(p.x, p.y)));
  view.closePath();
}

function drawOutline(quad, filled = true) {
  polygon(quad);
  if (filled) {
    view.fillStyle = "rgba(0, 255, 0, 0.18)";
    view.fill();
  }
  view.strokeStyle = "#53ff56";
  view.lineWidth = filled ? 3 : 1.5;
  view.stroke();
}

/** Grilla en perspectiva: ayuda a ver si el lienzo queda pegado a la pared. */
function drawGrid(t) {
  const [a, b, c, d] = tracker.referenceQuad;
  const mix = (p, q, k) => ({ x: p.x + (q.x - p.x) * k, y: p.y + (q.y - p.y) * k });
  const project = (p) => toScreen(applyHomography(result.homography, p), t);
  view.lineWidth = 1;
  view.beginPath();
  for (let i = 1; i < GRID_STEPS; i++) {
    const k = i / GRID_STEPS;
    for (const [from, to] of [
      [mix(a, b, k), mix(d, c, k)],
      [mix(a, d, k), mix(b, c, k)],
    ]) {
      const p = project(from);
      const q = project(to);
      view.moveTo(p.x, p.y);
      view.lineTo(q.x, q.y);
    }
  }
  view.stroke();
}

function render() {
  resizeOverlay();
  const t = frame.width ? coverTransform() : null;
  const screenQuad = mode === "tracking" && shownQuad ? shownQuad.map((p) => toScreen(p, t)) : null;
  paintView.render(painting, screenQuad);
  if (!t) return;

  if (mode === "marking") {
    view.drawImage(still, t.x, t.y, still.width * t.scale, still.height * t.scale);
    const screen = corners.map((c) => toScreen(c, t));
    if (screen.length === 4) drawOutline(sortCorners(screen));
    screen.forEach((p) => {
      view.beginPath();
      view.arc(p.x, p.y, 12, 0, Math.PI * 2);
      view.strokeStyle = "#53ff56";
      view.lineWidth = 3;
      view.stroke();
      view.fillStyle = "#fff";
      view.fillRect(p.x - 2, p.y - 2, 4, 4);
    });
  }

  if (screenQuad) {
    drawOutline(screenQuad, showGuide);
    if (showGuide) {
      drawGrid(t);
      view.fillStyle = "#fff";
      for (const p of result.points) {
        const s = toScreen(p, t);
        view.fillRect(s.x - 1.5, s.y - 1.5, 3, 3);
      }
    }
  }
}

function loop() {
  requestAnimationFrame(loop);
  try {
    if (mode === "tracking") track();
    render();
  } catch (error) {
    console.error(error);
    setStatus("Error al analizar la imagen. Tocá Empezar de nuevo");
  }
}

start();
loop();
