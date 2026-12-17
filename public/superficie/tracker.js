// Seguimiento de una superficie plana (sin marker) con OpenCV.js.
//
// 1. setReference(): guarda los detalles (features ORB) de la foto congelada.
// 2. update(): ubica esa foto en cada cuadro nuevo y devuelve dónde quedaron
//    las 4 esquinas. Para eso calcula una homografía referencia -> cuadro.
//      - Cuadro a cuadro sigue puntos con flujo óptico (rápido).
//      - Si se pierde, y cada tanto, los vuelve a buscar contra la foto (ORB).

const CONFIG = {
  referenceFeatures: 800,
  frameFeatures: 1000,
  regionScale: 1.8, // zona alrededor del lienzo donde se buscan detalles
  minReferenceFeatures: 30,
  matchRatio: 0.75,
  minMatches: 15,
  minInliers: 12,
  maxPoints: 160,
  refillBelow: 90,
  relocalizeEvery: 30, // cuadros entre correcciones contra la foto
  maxBackError: 1, // px, control ida y vuelta del flujo óptico
  ransacThreshold: 3,
};

export function applyHomography(h, { x, y }) {
  const w = h[6] * x + h[7] * y + h[8];
  return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
}

export function invert3x3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return null;
  return [
    A, c * h - b * i, b * f - c * e,
    B, a * i - c * g, c * d - a * f,
    C, b * g - a * h, a * e - b * d,
  ].map((v) => v / det);
}

export function isConvex(quad) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const c = quad[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    if (sign && Math.sign(cross) !== sign) return false;
    sign = Math.sign(cross);
  }
  return true;
}

export function area(quad) {
  let sum = 0;
  for (let i = 0; i < quad.length; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % quad.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function scaleAround(quad, factor) {
  const cx = quad.reduce((s, p) => s + p.x, 0) / quad.length;
  const cy = quad.reduce((s, p) => s + p.y, 0) / quad.length;
  return quad.map((p) => ({ x: cx + (p.x - cx) * factor, y: cy + (p.y - cy) * factor }));
}

export class PlaneTracker {
  constructor(cv) {
    this.cv = cv;
    this.orbReference = new cv.ORB(CONFIG.referenceFeatures);
    this.orbFrame = new cv.ORB(CONFIG.frameFeatures);
    this.matcher = new cv.BFMatcher(cv.NORM_HAMMING, false);
    this.reset();
  }

  reset() {
    this.referenceDescriptors?.delete();
    this.previousGray?.delete();
    this.referenceDescriptors = null;
    this.previousGray = null;
    this.referencePoints = [];
    this.referenceQuad = null;
    this.tracks = []; // { ref: punto en la foto, cur: punto en el cuadro actual }
    this.homography = null;
    this.frameCount = 0;
  }

  /** gray: cv.Mat de 1 canal. quad: 4 puntos en píxeles de esa imagen, en orden. */
  setReference(gray, quad) {
    this.reset();
    const mask = this.#polygonMask(gray, scaleAround(quad, CONFIG.regionScale));
    const { points, descriptors } = this.#detect(this.orbReference, gray, mask);
    mask.delete();

    if (points.length < CONFIG.minReferenceFeatures) {
      descriptors.delete();
      return { ok: false, features: points.length };
    }
    this.referencePoints = points;
    this.referenceDescriptors = descriptors;
    this.referenceQuad = quad.map((p) => ({ ...p }));
    return { ok: true, features: points.length };
  }

  update(gray) {
    if (!this.referenceDescriptors) return { state: "idle", quad: null, points: [] };
    this.frameCount++;

    let found = this.homography ? this.#follow(gray) : false;

    const due = this.frameCount % CONFIG.relocalizeEvery === 0;
    // Mientras está perdido busca cuadro por medio, para no trabar el celular
    const searching = !found && this.frameCount % 2 === 1;
    if (due || searching) found = this.#relocalize(gray) || found;

    if (found && this.tracks.length < CONFIG.refillBelow) this.#refill(gray);

    this.previousGray?.delete();
    this.previousGray = gray.clone();

    if (!found) {
      this.homography = null;
      this.tracks = [];
      return { state: "searching", quad: null, points: [] };
    }
    return {
      state: "tracking",
      quad: this.referenceQuad.map((p) => applyHomography(this.homography, p)),
      homography: this.homography,
      points: this.tracks.map((t) => t.cur),
    };
  }

  dispose() {
    this.reset();
    this.orbReference.delete();
    this.orbFrame.delete();
    this.matcher.delete();
  }

  // ----- interno -----

  #polygonMask(gray, polygon) {
    const cv = this.cv;
    const mask = cv.Mat.zeros(gray.rows, gray.cols, cv.CV_8UC1);
    const flat = polygon.flatMap((p) => [Math.round(p.x), Math.round(p.y)]);
    const contour = cv.matFromArray(polygon.length, 1, cv.CV_32SC2, flat);
    cv.fillConvexPoly(mask, contour, new cv.Scalar(255));
    contour.delete();
    return mask;
  }

  #detect(orb, gray, mask) {
    const cv = this.cv;
    const keypoints = new cv.KeyPointVector();
    const descriptors = new cv.Mat();
    const noMask = mask ?? new cv.Mat();
    orb.detectAndCompute(gray, noMask, keypoints, descriptors);
    const points = [];
    for (let i = 0; i < keypoints.size(); i++) {
      const { pt } = keypoints.get(i);
      points.push({ x: pt.x, y: pt.y });
    }
    keypoints.delete();
    if (!mask) noMask.delete();
    return { points, descriptors };
  }

  #toMat(points) {
    return this.cv.matFromArray(points.length, 1, this.cv.CV_32FC2, points.flatMap((p) => [p.x, p.y]));
  }

  /** Homografía con RANSAC. Devuelve null si el resultado no es creíble. */
  #solve(pairs) {
    const cv = this.cv;
    if (pairs.length < CONFIG.minInliers) return null;
    const src = this.#toMat(pairs.map((p) => p.ref));
    const dst = this.#toMat(pairs.map((p) => p.cur));
    const mask = new cv.Mat();
    const H = cv.findHomography(src, dst, cv.RANSAC, CONFIG.ransacThreshold, mask);

    let result = null;
    if (!H.empty()) {
      const h = Array.from(H.data64F);
      const inliers = pairs.filter((_, i) => mask.data[i]);
      const quad = this.referenceQuad.map((p) => applyHomography(h, p));
      const ratio = area(quad) / area(this.referenceQuad);
      const sameSide = this.referenceQuad.every((p) => h[6] * p.x + h[7] * p.y + h[8] > 0);
      if (inliers.length >= CONFIG.minInliers && sameSide && isConvex(quad) && ratio > 0.04 && ratio < 25) {
        result = { h, inliers };
      }
    }
    src.delete();
    dst.delete();
    mask.delete();
    H.delete();
    return result;
  }

  /** Sigue los puntos del cuadro anterior al actual (flujo óptico). */
  #follow(gray) {
    const cv = this.cv;
    if (!this.previousGray || this.tracks.length < CONFIG.minInliers) return false;

    const from = this.#toMat(this.tracks.map((t) => t.cur));
    const to = new cv.Mat();
    const back = new cv.Mat();
    const status = new cv.Mat();
    const backStatus = new cv.Mat();
    const error = new cv.Mat();
    const windowSize = new cv.Size(21, 21);
    const criteria = new cv.TermCriteria(cv.TermCriteria_EPS | cv.TermCriteria_COUNT, 30, 0.01);

    cv.calcOpticalFlowPyrLK(this.previousGray, gray, from, to, status, error, windowSize, 3, criteria);
    cv.calcOpticalFlowPyrLK(gray, this.previousGray, to, back, backStatus, error, windowSize, 3, criteria);

    const moved = [];
    for (let i = 0; i < this.tracks.length; i++) {
      if (!status.data[i] || !backStatus.data[i]) continue;
      const dx = back.data32F[i * 2] - from.data32F[i * 2];
      const dy = back.data32F[i * 2 + 1] - from.data32F[i * 2 + 1];
      if (Math.hypot(dx, dy) > CONFIG.maxBackError) continue;
      const x = to.data32F[i * 2];
      const y = to.data32F[i * 2 + 1];
      if (x < 0 || y < 0 || x >= gray.cols || y >= gray.rows) continue;
      moved.push({ ref: this.tracks[i].ref, cur: { x, y } });
    }
    [from, to, back, status, backStatus, error].forEach((m) => m.delete());

    const solved = this.#solve(moved);
    if (!solved) return false;
    this.homography = solved.h;
    this.tracks = solved.inliers;
    return true;
  }

  /** Busca la foto de referencia en el cuadro actual (ORB). */
  #relocalize(gray) {
    const cv = this.cv;
    const { points, descriptors } = this.#detect(this.orbFrame, gray, null);
    const pairs = [];

    if (points.length >= CONFIG.minMatches) {
      const matches = new cv.DMatchVectorVector();
      this.matcher.knnMatch(this.referenceDescriptors, descriptors, matches, 2);
      for (let i = 0; i < matches.size(); i++) {
        const candidates = matches.get(i);
        if (candidates.size() > 1) {
          const best = candidates.get(0);
          if (best.distance < CONFIG.matchRatio * candidates.get(1).distance) {
            pairs.push({ ref: this.referencePoints[best.queryIdx], cur: points[best.trainIdx] });
          }
        }
        candidates.delete();
      }
      matches.delete();
    }
    descriptors.delete();

    if (pairs.length < CONFIG.minMatches) return false;
    const solved = this.#solve(pairs);
    if (!solved) return false;
    this.homography = solved.h;
    this.tracks = solved.inliers.slice(0, CONFIG.maxPoints);
    return true;
  }

  /** Agrega puntos nuevos sobre la superficie para no quedarse sin referencias. */
  #refill(gray) {
    const cv = this.cv;
    const inverse = invert3x3(this.homography);
    const wanted = CONFIG.maxPoints - this.tracks.length;
    if (!inverse || wanted <= 0) return;

    const region = scaleAround(this.referenceQuad, CONFIG.regionScale).map((p) =>
      applyHomography(this.homography, p),
    );
    if (!isConvex(region)) return;
    const mask = this.#polygonMask(gray, region);
    for (const { cur } of this.tracks) {
      cv.circle(mask, new cv.Point(Math.round(cur.x), Math.round(cur.y)), 8, new cv.Scalar(0), -1);
    }
    const corners = new cv.Mat();
    cv.goodFeaturesToTrack(gray, corners, wanted, 0.01, 8, mask, 7);
    for (let i = 0; i < corners.rows; i++) {
      const cur = { x: corners.data32F[i * 2], y: corners.data32F[i * 2 + 1] };
      this.tracks.push({ ref: applyHomography(inverse, cur), cur });
    }
    corners.delete();
    mask.delete();
  }
}
