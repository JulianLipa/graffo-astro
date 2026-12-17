// Pintura sobre la superficie seguida.
// El dibujo vive en un canvas plano ("la pared de frente"). Cada cuadro se
// proyecta con perspectiva sobre las 4 esquinas que devuelve el seguimiento.
import { applyHomography, invert3x3 } from "./tracker.js";

const LONG_SIDE = 1024; // resolución del dibujo
// Efecto de la distancia. No hay metros: se compara contra la distancia desde
// la que se marcó el lienzo (1 = ahí mismo, 0.5 = a la mitad, 2 = al doble).
const BRUSHES = {
  // size: diámetro en pantalla a distancia 1 · soft: borde difuso a distancia 1
  default: { size: 18, soft: 0.35 },
  fatcap: { size: 44, soft: 0.5 },
};
// Cuánto cambia el trazo sobre la pared con la distancia.
// 1 = aerosol "físico" (en pantalla se ve siempre igual). Más alto = más notorio.
const DISTANCE_EXPONENT = 2.2;
const DISTANCE_RANGE = [0.35, 3];
const SIZE_RANGE = [3, 320]; // píxeles del dibujo
const MAX_BLUR = 90; // desenfoques enormes traban el celular
const MAX_JUMP = 0.25; // salto mayor a esto (fracción del lienzo) corta el trazo

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (value, [min, max]) => Math.min(max, Math.max(min, value));

/** Homografía que lleva el cuadrado (0,0)-(1,1) a un cuadrilátero: TL, TR, BR, BL. */
export function squareToQuad([p0, p1, p2, p3]) {
  const dx1 = p1.x - p2.x;
  const dx2 = p3.x - p2.x;
  const dy1 = p1.y - p2.y;
  const dy2 = p3.y - p2.y;
  const sx = p0.x - p1.x + p2.x - p3.x;
  const sy = p0.y - p1.y + p2.y - p3.y;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den;
  const h = (dx1 * sy - sx * dy1) / den;
  return [
    p1.x - p0.x + g * p1.x, p3.x - p0.x + h * p3.x, p0.x,
    p1.y - p0.y + g * p1.y, p3.y - p0.y + h * p3.y, p0.y,
    g, h, 1,
  ];
}

export class Painting {
  constructor() {
    this.canvas = document.createElement("canvas");
    this.context = this.canvas.getContext("2d");
    this.strokes = [];
    this.current = null;
    this.version = 0; // cambia cada vez que hay que volver a subir la textura
    this.referenceScale = 1; // píxeles del dibujo por píxel de pantalla al marcar
  }

  /** Crea un lienzo vacío a partir del cuadrilátero marcado (en pantalla). */
  setShape([tl, tr, br, bl]) {
    const width = (distance(tl, tr) + distance(bl, br)) / 2;
    const height = (distance(tl, bl) + distance(tr, br)) / 2;
    const scale = LONG_SIDE / Math.max(width, height);
    this.canvas.width = Math.max(1, Math.round(width * scale));
    this.canvas.height = Math.max(1, Math.round(height * scale));
    this.referenceScale = scale;
    this.clear();
  }

  /**
   * Qué saldría al pintar en `aim` (pantalla), dado dónde se ve el lienzo (`quad`):
   * posición y tamaño en el dibujo, distancia relativa y diámetro en pantalla.
   */
  measure(aim, quad, brush) {
    const toSurface = invert3x3(squareToQuad(quad));
    if (!toSurface) return null;

    const toPixels = (p) => {
      const uv = applyHomography(toSurface, p);
      return { x: uv.x * this.canvas.width, y: uv.y * this.canvas.height, u: uv.x, v: uv.y };
    };
    const point = toPixels(aim);
    if (point.u < -0.1 || point.u > 1.1 || point.v < -0.1 || point.v > 1.1) return null;

    // Píxeles del dibujo por píxel de pantalla en ese punto. Se toma la menor de
    // las dos direcciones principales, así mirar de costado no cuenta como alejarse.
    const right = toPixels({ x: aim.x + 1, y: aim.y });
    const down = toPixels({ x: aim.x, y: aim.y + 1 });
    const [a, c, b, d] = [right.x - point.x, right.y - point.y, down.x - point.x, down.y - point.y];
    const sum = a * a + b * b + c * c + d * d;
    const det = a * d - b * c;
    const scale = Math.sqrt((sum - Math.sqrt(Math.max(0, sum * sum - 4 * det * det))) / 2);

    const far = clamp(scale / this.referenceScale, DISTANCE_RANGE);
    const { size: baseSize, soft } = BRUSHES[brush];
    const size = clamp(baseSize * this.referenceScale * far ** DISTANCE_EXPONENT, SIZE_RANGE);
    // De lejos el borde se difumina; de cerca queda definido
    const blur = Math.min(MAX_BLUR, size * clamp(soft * far, [0.1, 0.9]));
    return { x: point.x, y: point.y, size, blur, far, screenSize: size / scale };
  }

  /**
   * Pinta donde apunta `aim`. Hay que llamarlo en cada cuadro mientras se
   * mantiene apretado el botón, con el resultado de measure().
   */
  spray(mark, color, brush) {
    if (!mark) return this.end();
    const next = { x: mark.x, y: mark.y, size: mark.size, blur: mark.blur };

    const last = this.current?.points.at(-1);
    if (last && distance(last, next) > MAX_JUMP * LONG_SIDE) this.end();
    if (!this.current) {
      this.current = { color, brush, points: [] };
      this.strokes.push(this.current);
    }
    const previous = this.current.points.at(-1);
    this.current.points.push(next);
    this.#segment(this.current, previous ?? next, next);
    this.version++;
  }

  end() {
    this.current = null;
  }

  undo() {
    this.end();
    this.strokes.pop();
    this.#redraw();
  }

  clear() {
    this.end();
    this.strokes = [];
    this.#redraw();
  }

  #redraw() {
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    for (const stroke of this.strokes) {
      stroke.points.forEach((point, i) => this.#segment(stroke, stroke.points[i - 1] ?? point, point));
    }
    this.version++;
  }

  #segment({ color, brush }, from, to) {
    const ctx = this.context;
    ctx.save();
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
    ctx.shadowColor = color;

    if (brush === "fatcap") {
      // Sellos elípticos interpolados para que no queden huecos al moverse rápido
      ctx.shadowBlur = to.blur;
      const steps = Math.max(1, Math.ceil(distance(from, to) / (to.size * 0.3)));
      for (let i = 1; i <= steps; i++) {
        const k = i / steps;
        ctx.beginPath();
        ctx.ellipse(
          from.x + (to.x - from.x) * k,
          from.y + (to.y - from.y) * k,
          to.size * 0.6, to.size * 0.4, 0, 0, Math.PI * 2,
        );
        ctx.fill();
      }
    } else {
      ctx.shadowBlur = to.blur;
      ctx.lineCap = "round";
      ctx.lineWidth = to.size;
      if (distance(from, to) < 0.5) {
        // Una línea de largo cero no se dibuja: va un punto
        ctx.beginPath();
        ctx.arc(to.x, to.y, to.size / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(from.x, from.y);
        ctx.lineTo(to.x, to.y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

const VERTEX_SHADER = `
  attribute vec2 uv;
  uniform mat3 homography;
  uniform vec2 screen;
  varying vec2 vUv;
  void main() {
    vec3 p = homography * vec3(uv, 1.0);
    // La coordenada w hace la corrección de perspectiva
    gl_Position = vec4(2.0 * p.x / screen.x - p.z, p.z - 2.0 * p.y / screen.y, 0.0, p.z);
    vUv = uv;
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  uniform sampler2D paint;
  varying vec2 vUv;
  void main() { gl_FragColor = texture2D(paint, vUv); }
`;

/** Dibuja el canvas de pintura deformado sobre el cuadrilátero (WebGL). */
export class PerspectiveView {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl");
    if (!gl) throw new Error("Este navegador no tiene WebGL");
    this.gl = gl;

    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, VERTEX_SHADER],
      [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);

    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const uv = gl.getAttribLocation(program, "uv");
    gl.enableVertexAttribArray(uv);
    gl.vertexAttribPointer(uv, 2, gl.FLOAT, false, 0, 0);

    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [name, value] of [
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
    ]) {
      gl.texParameteri(gl.TEXTURE_2D, name, value);
    }
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);

    this.homography = gl.getUniformLocation(program, "homography");
    this.screen = gl.getUniformLocation(program, "screen");
    this.uploaded = -1;
  }

  /**
   * quad: esquinas (TL, TR, BR, BL) en un área de areaWidth x areaHeight
   * (por defecto la pantalla, en píxeles CSS), o null para borrar.
   */
  render(
    painting,
    quad,
    areaWidth = window.innerWidth,
    areaHeight = window.innerHeight,
    ratio = window.devicePixelRatio || 1,
  ) {
    const { gl, canvas } = this;
    const width = Math.round(areaWidth * ratio);
    const height = Math.round(areaHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!quad) return;

    if (this.uploaded !== painting.version) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, painting.canvas);
      this.uploaded = painting.version;
    }
    const m = squareToQuad(quad);
    // WebGL espera la matriz por columnas
    gl.uniformMatrix3fv(this.homography, false, [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]);
    gl.uniform2f(this.screen, areaWidth, areaHeight);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
