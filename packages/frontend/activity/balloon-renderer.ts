import modelUrl from './assets/latex-balloon.glb?url'

export const balloonWidth = 120
export const balloonHeight = 176
export const balloonSaturation = 0.83

const bodySize = 118
const bodyCenter = 66
const columns = 8
const motionPreference = '(prefers-reduced-motion: reduce)'

type Point3 = [number, number, number]
type Model = { vertices: Float32Array; indices: Uint16Array; neck: Point3 }
type Balloon = {
  context: CanvasRenderingContext2D
  slot: Element
  hue: number
  lightness: number
  phase: number
  pace: number
  drag: number
  pose: Float32Array
  setReady: (ready: boolean) => void
}

const vertexShader = `
attribute vec3 position;
attribute vec3 normal;
uniform mat3 pose;
varying vec3 surfaceNormal;
void main() {
  vec3 point = pose * position;
  gl_Position = vec4(point.x * ${2 * bodySize / balloonWidth},
    point.y * ${2 * bodySize / balloonHeight} + ${1 - 2 * bodyCenter / balloonHeight}, -point.z, 1.0);
  surfaceNormal = pose * normal;
}
`

const fragmentShader = `
precision mediump float;
uniform vec2 latex;
varying vec3 surfaceNormal;
vec3 latexColor(float hue, float lightness) {
  vec3 key = mod(hue / 30.0 + vec3(0.0, 8.0, 4.0), 12.0);
  float chroma = ${balloonSaturation} * min(lightness, 1.0 - lightness);
  return lightness - chroma * clamp(min(key - 3.0, 9.0 - key), -1.0, 1.0);
}
void main() {
  vec3 n = normalize(surfaceNormal);
  vec3 color = latexColor(latex.x, latex.y);
  vec3 key = normalize(vec3(-0.58, 0.70, 0.69));
  vec3 halfKey = normalize(key + vec3(0.0, 0.0, 1.0));
  float diffuse = smoothstep(-0.60, 0.95, dot(n, key));
  float glint = max(dot(n, halfKey), 0.0);
  float sheen = 0.16 * pow(glint, 11.0) + 0.28 * pow(glint, 75.0);
  float rim = pow(1.0 - max(n.z, 0.0), 2.1) * max(dot(n, normalize(vec3(0.9, -0.2, 0.22))), 0.0);
  vec3 shaded = color * mix(0.44, 1.05, diffuse) + vec3(0.018, 0.024, 0.05);
  shaded += vec3(1.0, 0.97, 0.9) * sheen + vec3(0.25, 0.37, 0.52) * rim * 0.27;
  gl_FragColor = vec4(shaded, 1.0);
}
`

// The bundled GLB has one interleaved position/normal view and one index view.
async function loadModel(): Promise<Model> {
  const response = await fetch(modelUrl)
  if (!response.ok) throw new Error('Balloon model could not be loaded')
  const data = await response.arrayBuffer()
  const jsonEnd = 20 + new DataView(data).getUint32(12, true)
  const { bufferViews, extras } = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, jsonEnd - 20)))
  const base = jsonEnd + 8
  const [surface, faces] = bufferViews
  return {
    vertices: new Float32Array(data, base + surface.byteOffset, surface.byteLength / 4),
    indices: new Uint16Array(data, base + faces.byteOffset, faces.byteLength / 2),
    neck: extras.neck,
  }
}

function shader(gl: WebGLRenderingContext, type: number, source: string) {
  const compiled = gl.createShader(type)
  if (!compiled) throw new Error('Balloon shader could not be created')
  gl.shaderSource(compiled, source)
  gl.compileShader(compiled)
  if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(compiled) ?? 'Invalid balloon shader')
  return compiled
}

function setPose(matrix: Float32Array, pitch: number, yaw: number, roll: number) {
  const a = Math.cos(pitch), b = Math.sin(pitch)
  const c = Math.cos(yaw), d = Math.sin(yaw)
  const e = Math.cos(roll), f = Math.sin(roll)
  // Rotate around Y, then X, then Z in the camera's coordinate system.
  matrix[0] = e * c - f * b * d
  matrix[1] = f * c + e * b * d
  matrix[2] = -a * d
  matrix[3] = -f * a
  matrix[4] = e * a
  matrix[5] = b
  matrix[6] = e * d + f * b * c
  matrix[7] = f * d - e * b * c
  matrix[8] = a * c
}

function drawRibbon(balloon: Balloon, neck: Point3, flutter: number) {
  const { context: ctx, pose, hue, drag } = balloon
  const [x, y, z] = neck
  const neckX = balloonWidth / 2 + (pose[0]! * x + pose[3]! * y + pose[6]! * z) * bodySize
  const neckY = bodyCenter - (pose[1]! * x + pose[4]! * y + pose[7]! * z) * bodySize
  const curl = 7 + flutter * 3
  const tail = flutter * (6 + drag * 6)
  const length = 35 + drag * 6

  ctx.beginPath()
  ctx.moveTo(neckX, neckY)
  ctx.bezierCurveTo(neckX + curl, neckY + 9, neckX + tail - curl, neckY + 17, neckX + tail, neckY + length * .76)
  ctx.quadraticCurveTo(neckX + tail + 4, neckY + length * .89, neckX + tail + 1, neckY + length)
  ctx.lineWidth = 2
  ctx.lineCap = 'round'
  ctx.strokeStyle = `hsl(${hue} 55% 72% / .85)`
  ctx.stroke()
}

async function createRenderer() {
  const atlas = document.createElement('canvas')
  const gl = atlas.getContext('webgl', { alpha: true, antialias: true, preserveDrawingBuffer: true })
  if (!gl) return null
  const model = await loadModel()
  const program = gl.createProgram()
  if (!program) return null
  gl.attachShader(program, shader(gl, gl.VERTEX_SHADER, vertexShader))
  gl.attachShader(program, shader(gl, gl.FRAGMENT_SHADER, fragmentShader))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'Invalid balloon renderer')
  gl.useProgram(program)
  const pose = gl.getUniformLocation(program, 'pose')
  const latex = gl.getUniformLocation(program, 'latex')

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ARRAY_BUFFER, model.vertices, gl.STATIC_DRAW)
  for (const [name, offset] of [['position', 0], ['normal', 12]] as const) {
    const location = gl.getAttribLocation(program, name)
    gl.enableVertexAttribArray(location)
    gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 24, offset)
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer())
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, model.indices, gl.STATIC_DRAW)
  gl.enable(gl.DEPTH_TEST)
  gl.enable(gl.CULL_FACE)

  return {
    atlas,
    draw(balloons: Balloon[], time: number, dt: number, reduced: boolean) {
      const width = Math.min(balloons.length, columns) * balloonWidth
      const height = Math.ceil(balloons.length / columns) * balloonHeight
      if (atlas.width !== width) atlas.width = width
      if (atlas.height !== height) atlas.height = height
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      // Share one GPU context and one mesh across all visible balloons.
      balloons.forEach((balloon, index) => {
        const wave = (reduced ? 0 : time) * balloon.pace + balloon.phase
        const tension = Number(!reduced && balloon.slot.classList.contains('flying-balloon'))
        balloon.drag += (tension - balloon.drag) * (reduced ? 1 : 1 - Math.exp(-dt * 7))
        setPose(balloon.pose, 0.11 + Math.sin(wave * .8) * .14, Math.sin(wave) * .32, Math.cos(wave - .24) * .14)
        const col = index % columns
        const row = Math.floor(index / columns)
        gl.viewport(col * balloonWidth, height - (row + 1) * balloonHeight, balloonWidth, balloonHeight)
        gl.uniformMatrix3fv(pose, false, balloon.pose)
        gl.uniform2f(latex, balloon.hue, balloon.lightness)
        gl.drawElements(gl.TRIANGLES, model.indices.length, gl.UNSIGNED_SHORT, 0)
      })
      gl.flush()
      balloons.forEach((balloon, index) => {
        const left = index % columns * balloonWidth
        const top = Math.floor(index / columns) * balloonHeight
        const wave = (reduced ? 0 : time) * balloon.pace + balloon.phase
        balloon.context.clearRect(0, 0, balloonWidth, balloonHeight)
        drawRibbon(balloon, model.neck, Math.sin(wave - 1.15) + Math.sin(wave * 2.2) * .23)
        balloon.context.drawImage(atlas, left, top, balloonWidth, balloonHeight, 0, 0, balloonWidth, balloonHeight)
        balloon.setReady(true)
      })
    },
  }
}

let scene: Promise<Awaited<ReturnType<typeof createRenderer>>> | undefined
let frames: ReturnType<typeof animate> | undefined

function animate(renderer: NonNullable<Awaited<ReturnType<typeof createRenderer>>>) {
  const active = new Map<Element, Balloon>()
  const visible = new Set<Balloon>()
  const reduced = window.matchMedia(motionPreference)
  let frame = 0
  let previous = -Infinity
  let lost = false
  function schedule() {
    if (!frame && visible.size && !lost) frame = requestAnimationFrame(tick)
  }
  function tick(now: number) {
    frame = 0
    if (lost || !visible.size) return
    const elapsed = now - previous
    if (elapsed >= 28 || reduced.matches) {
      renderer.draw([...visible], now / 1000, Math.min(elapsed / 1000, .08), reduced.matches)
      previous = now
    }
    if (!reduced.matches) schedule()
  }
  const observer = new IntersectionObserver((changes) => {
    for (const { target, isIntersecting } of changes) {
      const balloon = active.get(target)
      if (balloon && isIntersecting) visible.add(balloon)
      else if (balloon) visible.delete(balloon)
    }
    schedule()
  })
  reduced.addEventListener('change', schedule)
  renderer.atlas.addEventListener('webglcontextlost', () => {
    lost = true
    visible.clear()
    for (const balloon of active.values()) balloon.setReady(false)
  })
  return {
    add(canvas: HTMLCanvasElement, balloon: Balloon) {
      if (lost) return
      active.set(canvas, balloon)
      observer.observe(canvas)
    },
    remove(canvas: HTMLCanvasElement) {
      const balloon = active.get(canvas)
      if (balloon) visible.delete(balloon)
      active.delete(canvas)
      observer.unobserve(canvas)
    },
  }
}

export function mountBalloon(canvas: HTMLCanvasElement, hue: number, lightness: number, setReady: Balloon['setReady']) {
  const target = canvas.getContext('2d')
  const slot = canvas.closest('.balloon-slot')
  if (!target || !slot) return
  let removed = false
  scene ??= createRenderer().catch(() => null)
  void scene.then((renderer) => {
    if (!renderer || removed) return
    frames ??= animate(renderer)
    frames.add(canvas, {
      context: target, slot, hue, lightness, phase: Math.random() * Math.PI * 2, pace: .85 + Math.random() * .5,
      drag: 0, pose: new Float32Array(9), setReady,
    })
  })
  return () => {
    removed = true
    frames?.remove(canvas)
  }
}
