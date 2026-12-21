import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'
import { Sparkles, Grid3x3, Sun, Sunset, Moon } from 'lucide-react'

type TimeMood = 'sunset' | 'day' | 'night'

interface MoodConfig {
  label: string
  skyTop: number
  skyMid: number
  skyHorizon: number
  sunColor: number
  sunDir: [number, number, number]
  starStrength: number
  fogColor: number
  fogDensity: number
  waterDeep: number
  waterShallow: number
  foamColor: number
  keyColor: number
  keyIntensity: number
  hemiSky: number
  hemiGround: number
  hemiIntensity: number
  rimColor: number
  rimIntensity: number
  beaconIntensity: number
  exposure: number
}

const MOODS: Record<TimeMood, MoodConfig> = {
  sunset: {
    label: 'Sunset',
    skyTop: 0x111a36,
    skyMid: 0x5c3766,
    skyHorizon: 0xf48c42,
    sunColor: 0xffe4a8,
    sunDir: [-0.55, 0.21, -0.81],
    starStrength: 0.35,
    fogColor: 0x452d48,
    fogDensity: 0.014,
    waterDeep: 0x0b223d,
    waterShallow: 0x187b7d,
    foamColor: 0xffe8cc,
    keyColor: 0xffac64,
    keyIntensity: 2.75,
    hemiSky: 0xee9c74,
    hemiGround: 0x1a1e33,
    hemiIntensity: 0.62,
    rimColor: 0x67b8e3,
    rimIntensity: 1.05,
    beaconIntensity: 2.1,
    exposure: 1.02,
  },
  day: {
    label: 'Day',
    skyTop: 0x154d8a,
    skyMid: 0x4b9cd3,
    skyHorizon: 0xd4eef9,
    sunColor: 0xfff8de,
    sunDir: [0.48, 0.44, -0.76],
    starStrength: 0.0,
    fogColor: 0x8ecae6,
    fogDensity: 0.01,
    waterDeep: 0x0c4a75,
    waterShallow: 0x20a4a1,
    foamColor: 0xf8fcff,
    keyColor: 0xfff5e0,
    keyIntensity: 2.85,
    hemiSky: 0xb7e4ff,
    hemiGround: 0x294435,
    hemiIntensity: 0.72,
    rimColor: 0xfde68a,
    rimIntensity: 0.75,
    beaconIntensity: 0.55,
    exposure: 0.98,
  },
  night: {
    label: 'Night',
    skyTop: 0x030610,
    skyMid: 0x0b1730,
    skyHorizon: 0x1a3254,
    sunColor: 0xdbeafe,
    sunDir: [-0.46, 0.32, -0.83],
    starStrength: 1.0,
    fogColor: 0x091324,
    fogDensity: 0.017,
    waterDeep: 0x051022,
    waterShallow: 0x104160,
    foamColor: 0x8fbdf5,
    keyColor: 0x9ac2fc,
    keyIntensity: 1.65,
    hemiSky: 0x3b5998,
    hemiGround: 0x0a101d,
    hemiIntensity: 0.48,
    rimColor: 0xf59e42,
    rimIntensity: 1.25,
    beaconIntensity: 3.4,
    exposure: 1.08,
  },
}

// Deterministic 2D value noise + FBM for sculpted island terrain
function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123
  return h - Math.floor(h)
}

function noise2(x: number, y: number): number {
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2(ix, iy)
  const b = hash2(ix + 1, iy)
  const c = hash2(ix, iy + 1)
  const d = hash2(ix + 1, iy + 1)
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy
}

function fbm(x: number, y: number): number {
  let value = 0
  let amp = 0.5
  let freq = 1
  for (let i = 0; i < 4; i++) {
    value += amp * noise2(x * freq, y * freq)
    freq *= 2.04
    amp *= 0.48
  }
  return value
}

// Analytic terrain elevation for main island + two outer islets
function getIslandHeight(x: number, z: number): number {
  const rMain = Math.hypot(x * 0.92, z * 1.04)
  const cove = Math.exp(-((x - 1.9) * (x - 1.9) + (z - 1.7) * (z - 1.7)) * 0.52) * 1.15
  const n = fbm(x * 0.34 + 3.1, z * 0.34 + 5.7)
  const mainMask = Math.max(0, 1 - (rMain / 4.45) ** 2.15)
  const peak = Math.exp(-((x + 0.55) * (x + 0.55) + (z + 0.5) * (z + 0.5)) * 0.32) * 1.95
  const bluff = Math.exp(-((x - 2.05) * (x - 2.05) + (z + 1.15) * (z + 1.15)) * 0.65) * 1.15

  const isletA = Math.exp(-((x + 5.4) * (x + 5.4) + (z - 2.4) * (z - 2.4)) * 0.55) * 1.55
  const isletB = Math.exp(-((x - 5.1) * (x - 5.1) + (z - 3.6) * (z - 3.6)) * 0.72) * 1.25

  const raw =
    mainMask * (0.95 + n * 1.75) +
    peak * (0.72 + n * 0.5) +
    bluff +
    isletA * (0.75 + n * 0.4) +
    isletB * (0.75 + n * 0.4) -
    cove

  return raw - 0.58
}

const SKY_VERT = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldDir = normalize(wp.xyz);
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`

const SKY_FRAG = /* glsl */ `
  uniform vec3 uTopColor;
  uniform vec3 uMidColor;
  uniform vec3 uHorizonColor;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uStarStrength;
  uniform float uTime;
  varying vec3 vWorldDir;

  float starHash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    float h = clamp(dir.y, -0.15, 1.0);
    float horizonMix = smoothstep(-0.04, 0.24, h);
    float zenithMix = smoothstep(0.16, 0.76, h);

    vec3 col = mix(uHorizonColor, uMidColor, horizonMix);
    col = mix(col, uTopColor, zenithMix);

    // Warm horizon atmospheric glow band
    float band = exp(-abs(h - 0.025) * 12.0);
    col += uHorizonColor * band * 0.32;

    // Sun / Moon disc & atmospheric scattering halo
    vec3 sunDir = normalize(uSunDir);
    float sunDot = max(dot(dir, sunDir), 0.0);
    float halo = pow(sunDot, 7.0) * 0.36 + pow(sunDot, 42.0) * 0.55;
    float disc = smoothstep(0.9962, 0.9984, sunDot);
    col += uSunColor * (halo + disc * 1.95);

    // Subtle procedural twinkling starfield for sunset/night skies
    if (uStarStrength > 0.01 && dir.y > 0.05) {
      vec3 cell = floor(dir * 145.0);
      float rnd = starHash(cell);
      if (rnd > 0.991) {
        float twinkle = 0.6 + 0.4 * sin(uTime * 2.4 + rnd * 60.0);
        float elevFade = smoothstep(0.06, 0.32, dir.y);
        col += vec3(0.92, 0.96, 1.0) * twinkle * elevFade * uStarStrength * 1.15;
      }
    }

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

const WATER_VERT = /* glsl */ `
  uniform float uTime;
  varying vec3 vWorldPos;

  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    float w1 = sin(wp.x * 0.85 + uTime * 1.35) * cos(wp.z * 0.68 + uTime * 1.1) * 0.065;
    float w2 = sin((wp.x * 0.55 - wp.z * 0.92) * 1.6 + uTime * 2.05) * 0.032;
    float w3 = cos(length(wp.xz) * 1.25 - uTime * 1.65) * 0.018;
    wp.y += w1 + w2 + w3;
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`

const WATER_FRAG = /* glsl */ `
  uniform float uTime;
  uniform vec3 uDeepColor;
  uniform vec3 uShallowColor;
  uniform vec3 uFoamColor;
  uniform vec3 uSkyHorizon;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform vec2 uRippleCenter;
  uniform float uRippleAge;

  varying vec3 vWorldPos;

  float wHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  float wNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(wHash(i), wHash(i + vec2(1.0, 0.0)), u.x),
      mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void main() {
    vec2 p = vWorldPos.xz;
    float n1 = wNoise(p * 1.35 + vec2(uTime * 0.28, -uTime * 0.22));
    float n2 = wNoise(p * 2.9 - vec2(uTime * 0.42, uTime * 0.31));
    float warp = (n1 - 0.5) * 0.65 + (n2 - 0.5) * 0.25;

    // Cove indent on front-right so foam hugs actual beach silhouette
    float coveIndent = exp(-dot(p - vec2(1.9, 1.7), p - vec2(1.9, 1.7)) * 0.45) * 0.85;
    float distMain = length(vec2(p.x * 0.92, p.y * 1.04)) + coveIndent - 3.45 + warp * 0.35;
    float distA = length(p - vec2(-5.4, 2.4)) - 1.25 + warp * 0.22;
    float distB = length(p - vec2(5.1, 3.6)) - 1.02 + warp * 0.2;
    float shoreDist = min(distMain, min(distA, distB));

    // Shallow emerald-turquoise lagoon fading smoothly to deep ocean
    float shallow = exp(-max(shoreDist, 0.0) * 0.52);
    vec3 col = mix(uDeepColor, uShallowColor, clamp(shallow, 0.0, 1.0));

    // Subtle organic wave facet shimmer
    float crest = smoothstep(0.62, 0.92, n1 * 0.6 + n2 * 0.4);
    col += uShallowColor * crest * 0.14;

    // Perturbed wave normal for Fresnel & crisp sun glints
    float nx = cos(p.x * 1.45 + uTime * 1.55) * 0.14 + (n2 - 0.5) * 0.12;
    float nz = sin(p.y * 1.35 + uTime * 1.35) * 0.14 + (n1 - 0.5) * 0.12;
    vec3 N = normalize(vec3(nx, 1.0, nz));
    vec3 V = normalize(cameraPosition - vWorldPos);
    float fresnel = pow(1.0 - max(dot(N, V), 0.0), 3.0);
    col = mix(col, uSkyHorizon * 0.88, fresnel * 0.52);

    // Shimmering sun reflection path
    vec3 L = normalize(uSunDir);
    vec3 H = normalize(L + V);
    float spec = pow(max(dot(N, H), 0.0), 110.0);
    float glint = pow(max(dot(N, H), 0.0), 18.0) * 0.16;
    col += uSunColor * (spec * 1.55 + glint);

    // Delicate organic broken surf right along the shore edge
    float surfNoise = smoothstep(0.32, 0.78, n2 + sin(shoreDist * 11.0 - uTime * 3.1) * 0.25);
    float innerFoam = smoothstep(0.32, 0.0, abs(shoreDist)) * (0.35 + 0.65 * surfNoise);
    float waveLace = smoothstep(0.11, 0.0, abs(shoreDist - 0.36 - sin(uTime * 1.8) * 0.08)) * surfNoise * 0.42;
    col = mix(col, uFoamColor, clamp(innerFoam * 0.72 + waveLace, 0.0, 0.78));

    // Interactive click-to-ripple sonar wave
    if (uRippleAge < 2.4) {
      float rDist = length(p - uRippleCenter);
      float ringRadius = uRippleAge * 4.4;
      float ringBand = exp(-pow((rDist - ringRadius) * 4.8, 2.0));
      float fade = clamp(1.0 - uRippleAge / 2.4, 0.0, 1.0);
      col += uSunColor * ringBand * fade * 1.35;
    }

    // Smooth atmospheric blend into distant horizon
    float edgeFade = smoothstep(32.0, 13.5, length(p));
    col = mix(uSkyHorizon * 0.58, col, edgeFade);

    gl_FragColor = vec4(col, 0.96);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`

export default function Hero3DCanvas() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const [mood, setMood] = useState<TimeMood>('sunset')
  const [wireframe, setWireframe] = useState(false)
  const [fps, setFps] = useState(60)
  const [ringsCleared, setRingsCleared] = useState(0)
  const [webglFailed, setWebglFailed] = useState(false)

  const moodRef = useRef<TimeMood>(mood)
  moodRef.current = mood
  const wireRef = useRef<boolean>(wireframe)
  wireRef.current = wireframe

  const hooksRef = useRef<{
    applyMood?: (m: TimeMood) => void
    applyWireframe?: (w: boolean) => void
    triggerBoost?: () => void
  }>({})

  useEffect(() => {
    hooksRef.current.applyMood?.(mood)
  }, [mood])

  useEffect(() => {
    hooksRef.current.applyWireframe?.(wireframe)
  }, [wireframe])

  useEffect(() => {
    const container = hostRef.current
    if (!container) return

    let renderer: THREE.WebGLRenderer
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      })
    } catch {
      setWebglFailed(true)
      return
    }

    const initW = Math.max(280, container.clientWidth || 720)
    const initH = Math.max(300, container.clientHeight || 500)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    renderer.setSize(initW, initH, false)
    renderer.toneMapping = THREE.ACESFilmicToneMapping
    renderer.toneMappingExposure = MOODS[moodRef.current].exposure
    renderer.shadowMap.enabled = true
    renderer.shadowMap.type = THREE.PCFShadowMap
    renderer.domElement.style.width = '100%'
    renderer.domElement.style.height = '100%'
    renderer.domElement.style.display = 'block'
    renderer.domElement.style.cursor = 'grab'
    container.innerHTML = ''
    container.appendChild(renderer.domElement)

    const scene = new THREE.Scene()
    const preset0 = MOODS[moodRef.current]
    scene.fog = new THREE.FogExp2(preset0.fogColor, preset0.fogDensity)

    // Calibrated subtle IBL reflections so shadows retain rich contrast
    const pmrem = new THREE.PMREMGenerator(renderer)
    const roomEnv = new RoomEnvironment()
    const envTarget = pmrem.fromScene(roomEnv, 0.04)
    scene.environment = envTarget.texture
    scene.environmentIntensity = 0.24

    const camera = new THREE.PerspectiveCamera(38, initW / initH, 0.15, 180)
    const lookTarget = new THREE.Vector3(0, 1.32, 0)

    // Three-point sunset/day/night lighting rig
    const hemiLight = new THREE.HemisphereLight(preset0.hemiSky, preset0.hemiGround, preset0.hemiIntensity)
    scene.add(hemiLight)

    const keyLight = new THREE.DirectionalLight(preset0.keyColor, preset0.keyIntensity)
    keyLight.position.set(preset0.sunDir[0] * 18, preset0.sunDir[1] * 22 + 5, preset0.sunDir[2] * 18)
    keyLight.castShadow = true
    keyLight.shadow.mapSize.set(1024, 1024)
    keyLight.shadow.camera.near = 2
    keyLight.shadow.camera.far = 42
    const sc = 8.5
    keyLight.shadow.camera.left = -sc
    keyLight.shadow.camera.right = sc
    keyLight.shadow.camera.top = sc
    keyLight.shadow.camera.bottom = -sc
    keyLight.shadow.bias = -0.0005
    keyLight.shadow.normalBias = 0.03
    scene.add(keyLight)

    const rimLight = new THREE.DirectionalLight(preset0.rimColor, preset0.rimIntensity)
    rimLight.position.set(9, 7, 10)
    scene.add(rimLight)

    // Disposables tracker
    const geometries: THREE.BufferGeometry[] = []
    const materials: THREE.Material[] = []
    const wireMaterials: THREE.MeshStandardMaterial[] = []
    const trackGeo = <T extends THREE.BufferGeometry>(g: T) => { geometries.push(g); return g }
    const trackMat = <T extends THREE.Material>(m: T, wireable = false) => {
      materials.push(m)
      if (wireable && m instanceof THREE.MeshStandardMaterial) wireMaterials.push(m)
      return m
    }

    // 1. Custom GLSL Atmospheric Sky Dome
    const skyUniforms = {
      uTopColor: { value: new THREE.Color(preset0.skyTop) },
      uMidColor: { value: new THREE.Color(preset0.skyMid) },
      uHorizonColor: { value: new THREE.Color(preset0.skyHorizon) },
      uSunColor: { value: new THREE.Color(preset0.sunColor) },
      uSunDir: { value: new THREE.Vector3(...preset0.sunDir).normalize() },
      uStarStrength: { value: preset0.starStrength },
      uTime: { value: 0 },
    }
    const skyGeo = trackGeo(new THREE.SphereGeometry(85, 40, 28))
    const skyMat = trackMat(new THREE.ShaderMaterial({
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      uniforms: skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
    }))
    scene.add(new THREE.Mesh(skyGeo, skyMat))

    // 2. Sculpted Procedural Island Terrain (rich stylized emerald / cliff / beach vertex colors)
    const terrainSize = 18
    const terrainSegs = 112
    const terrainGeo = trackGeo(new THREE.PlaneGeometry(terrainSize, terrainSize, terrainSegs, terrainSegs))
    terrainGeo.rotateX(-Math.PI / 2)
    const tPos = terrainGeo.attributes.position as THREE.BufferAttribute
    const colors = new Float32Array(tPos.count * 3)

    const cDeepSand = new THREE.Color(0xb88b52)
    const cBeach = new THREE.Color(0xdcb57c)
    const cGrassLow = new THREE.Color(0x2f7d57)
    const cGrassHigh = new THREE.Color(0x1d543e)
    const cCliff = new THREE.Color(0x745546)
    const cPeak = new THREE.Color(0x8c8278)
    const tmpCol = new THREE.Color()

    for (let i = 0; i < tPos.count; i++) {
      tPos.setY(i, getIslandHeight(tPos.getX(i), tPos.getZ(i)))
    }
    terrainGeo.computeVertexNormals()
    const tNorm = terrainGeo.attributes.normal as THREE.BufferAttribute

    for (let i = 0; i < tPos.count; i++) {
      const y = tPos.getY(i)
      const ny = tNorm.getY(i)
      const slope = 1 - Math.max(0, Math.min(1, ny))
      if (y < 0.04) {
        tmpCol.copy(cDeepSand)
      } else if (y < 0.34) {
        tmpCol.copy(cDeepSand).lerp(cBeach, (y - 0.04) / 0.3)
      } else if (y < 1.35) {
        tmpCol.copy(cGrassLow).lerp(cGrassHigh, (y - 0.34) / 1.01)
      } else if (y < 2.25) {
        tmpCol.copy(cGrassHigh).lerp(cCliff, (y - 1.35) / 0.9)
      } else {
        tmpCol.copy(cCliff).lerp(cPeak, Math.min(1, (y - 2.25) / 0.85))
      }
      if (y > 0.25 && slope > 0.14) {
        tmpCol.lerp(cCliff, Math.min(0.92, (slope - 0.14) * 3.0))
      }
      colors[i * 3] = tmpCol.r
      colors[i * 3 + 1] = tmpCol.g
      colors[i * 3 + 2] = tmpCol.b
    }
    terrainGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))

    const terrainMat = trackMat(new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.03,
      flatShading: true,
    }), true)
    const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat)
    terrainMesh.castShadow = true
    terrainMesh.receiveShadow = true
    scene.add(terrainMesh)

    // 3. Custom GLSL Stylized Ocean Water
    const waterUniforms = {
      uTime: { value: 0 },
      uDeepColor: { value: new THREE.Color(preset0.waterDeep) },
      uShallowColor: { value: new THREE.Color(preset0.waterShallow) },
      uFoamColor: { value: new THREE.Color(preset0.foamColor) },
      uSkyHorizon: { value: new THREE.Color(preset0.skyHorizon) },
      uSunColor: { value: new THREE.Color(preset0.sunColor) },
      uSunDir: { value: new THREE.Vector3(...preset0.sunDir).normalize() },
      uRippleCenter: { value: new THREE.Vector2(0, 0) },
      uRippleAge: { value: 99 },
    }
    const waterGeo = trackGeo(new THREE.PlaneGeometry(66, 66, 96, 96))
    waterGeo.rotateX(-Math.PI / 2)
    const waterMat = trackMat(new THREE.ShaderMaterial({
      vertexShader: WATER_VERT,
      fragmentShader: WATER_FRAG,
      uniforms: waterUniforms,
      transparent: true,
    }))
    scene.add(new THREE.Mesh(waterGeo, waterMat))

    // 4. Instanced Stylized Pine & Coastal Foliage Clusters
    const treePositions: Array<{ x: number; y: number; z: number; s: number; rot: number; tint: number }> = []
    for (let i = 0; i < 72; i++) {
      const ang = i * 2.399963 + 0.4
      const rad = 0.85 + Math.sqrt(i / 72) * 3.55
      const tx = Math.cos(ang) * rad
      const tz = Math.sin(ang) * rad
      if (Math.hypot(tx - 2.05, tz + 1.15) < 0.95) continue
      if (Math.hypot(tx + 0.55, tz + 0.5) < 1.05) continue
      const ty = getIslandHeight(tx, tz)
      if (ty < 0.34 || ty > 1.75) continue
      treePositions.push({
        x: tx,
        y: ty,
        z: tz,
        s: 0.65 + (hash2(i * 1.7, i * 3.1) * 0.62),
        rot: hash2(i * 4.3, i * 2.1) * Math.PI * 2,
        tint: hash2(i * 5.7, i * 1.3),
      })
    }

    const trunkGeo = trackGeo(new THREE.CylinderGeometry(0.035, 0.06, 0.28, 6))
    const trunkMat = trackMat(new THREE.MeshStandardMaterial({ color: 0x4d3326, roughness: 0.92 }), true)
    const canopyLowGeo = trackGeo(new THREE.ConeGeometry(0.28, 0.52, 7))
    const canopyTopGeo = trackGeo(new THREE.ConeGeometry(0.2, 0.44, 7))
    const canopyMat = trackMat(new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.78,
      flatShading: true,
    }), true)

    const trunkInst = new THREE.InstancedMesh(trunkGeo, trunkMat, treePositions.length)
    const canopyLowInst = new THREE.InstancedMesh(canopyLowGeo, canopyMat, treePositions.length)
    const canopyTopInst = new THREE.InstancedMesh(canopyTopGeo, canopyMat, treePositions.length)
    trunkInst.castShadow = true
    canopyLowInst.castShadow = true
    canopyTopInst.castShadow = true
    canopyLowInst.receiveShadow = true

    const dummy = new THREE.Object3D()
    const pineA = new THREE.Color(0x1f5c41)
    const pineB = new THREE.Color(0x3a7d50)
    const pineC = new THREE.Color(0x174032)

    treePositions.forEach((t, idx) => {
      dummy.position.set(t.x, t.y + 0.1 * t.s, t.z)
      dummy.rotation.set(0, t.rot, 0)
      dummy.scale.setScalar(t.s)
      dummy.updateMatrix()
      trunkInst.setMatrixAt(idx, dummy.matrix)

      dummy.position.set(t.x, t.y + 0.4 * t.s, t.z)
      dummy.updateMatrix()
      canopyLowInst.setMatrixAt(idx, dummy.matrix)

      dummy.position.set(t.x, t.y + 0.68 * t.s, t.z)
      dummy.rotation.set(0, t.rot + 0.45, 0)
      dummy.updateMatrix()
      canopyTopInst.setMatrixAt(idx, dummy.matrix)

      const c = tmpCol.copy(pineA).lerp(t.tint > 0.5 ? pineB : pineC, Math.abs(t.tint - 0.5) * 2)
      canopyLowInst.setColorAt(idx, c)
      canopyTopInst.setColorAt(idx, c.clone().offsetHSL(0.01, 0.04, 0.05))
    })
    scene.add(trunkInst, canopyLowInst, canopyTopInst)

    // 5. Coastal Lighthouse on Eastern Bluff
    const lhX = 2.05
    const lhZ = -1.15
    const lhY = getIslandHeight(lhX, lhZ)
    const lighthouse = new THREE.Group()
    lighthouse.position.set(lhX, lhY - 0.08, lhZ)

    const matWall = trackMat(new THREE.MeshStandardMaterial({ color: 0xded6c8, roughness: 0.78 }), true)
    const matRoof = trackMat(new THREE.MeshStandardMaterial({ color: 0xc94f2d, roughness: 0.62 }), true)
    const matIron = trackMat(new THREE.MeshStandardMaterial({ color: 0x1b2130, roughness: 0.45, metalness: 0.55 }), true)
    const matLantern = trackMat(new THREE.MeshStandardMaterial({
      color: 0xfff5d6,
      emissive: new THREE.Color(0xffc971),
      emissiveIntensity: preset0.beaconIntensity,
      roughness: 0.18,
    }))

    const lhBase = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.28, 0.36, 0.35, 10)), matIron)
    lhBase.position.y = 0.17
    lhBase.castShadow = true
    const lhTower = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.18, 0.27, 1.15, 12)), matWall)
    lhTower.position.y = 0.88
    lhTower.castShadow = true
    const lhBand = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.225, 0.245, 0.28, 12)), matRoof)
    lhBand.position.y = 0.86
    const lhDeck = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.25, 0.22, 0.07, 12)), matIron)
    lhDeck.position.y = 1.48
    const lhGlass = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.14, 0.14, 0.26, 10)), matLantern)
    lhGlass.position.y = 1.64
    const lhCap = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(0.21, 0.26, 10)), matRoof)
    lhCap.position.y = 1.88

    // Sleek atmospheric lighthouse light beam
    const beamGroup = new THREE.Group()
    beamGroup.position.y = 1.64
    const beamGeo = trackGeo(new THREE.ConeGeometry(0.46, 3.8, 16, 1, true))
    beamGeo.translate(0, -1.9, 0)
    beamGeo.rotateX(Math.PI / 2)
    const beamMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xffd78a,
      transparent: true,
      opacity: 0.095,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }))
    const beamA = new THREE.Mesh(beamGeo, beamMat)
    const beamB = new THREE.Mesh(beamGeo, beamMat)
    beamB.rotation.y = Math.PI
    beamGroup.add(beamA, beamB)

    const beaconPoint = new THREE.PointLight(0xffcb77, preset0.beaconIntensity * 1.2, 7.5, 1.8)
    beaconPoint.position.y = 1.64

    lighthouse.add(lhBase, lhTower, lhBand, lhDeck, lhGlass, lhCap, beamGroup, beaconPoint)
    scene.add(lighthouse)

    // 6. Ancient Weathered Sandstone Portal Arch + Floating Crystal
    const archX = -0.55
    const archZ = -0.5
    const archY = getIslandHeight(archX, archZ)
    const portalGroup = new THREE.Group()
    portalGroup.position.set(archX, archY - 0.1, archZ)
    portalGroup.rotation.y = 0.42

    const matRuins = trackMat(new THREE.MeshStandardMaterial({ color: 0x9b8c79, roughness: 0.88, flatShading: true }), true)
    const matRuinsTrim = trackMat(new THREE.MeshStandardMaterial({ color: 0x5c5349, roughness: 0.82 }), true)
    const matCrystal = trackMat(new THREE.MeshStandardMaterial({
      color: 0x7dd3fc,
      emissive: new THREE.Color(0x38bdf8),
      emissiveIntensity: 1.55,
      roughness: 0.15,
      metalness: 0.2,
    }))

    const pillarGeo = trackGeo(new THREE.BoxGeometry(0.24, 1.08, 0.28))
    const pedGeo = trackGeo(new THREE.BoxGeometry(0.32, 0.16, 0.36))
    const pLeft = new THREE.Mesh(pillarGeo, matRuins)
    pLeft.position.set(-0.48, 0.56, 0)
    pLeft.castShadow = true
    const pLeftPed = new THREE.Mesh(pedGeo, matRuinsTrim)
    pLeftPed.position.set(-0.48, 0.08, 0)
    const pRight = new THREE.Mesh(pillarGeo, matRuins)
    pRight.position.set(0.48, 0.56, 0)
    pRight.castShadow = true
    const pRightPed = new THREE.Mesh(pedGeo, matRuinsTrim)
    pRightPed.position.set(0.48, 0.08, 0)
    const lintel = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.38, 0.2, 0.34)), matRuins)
    lintel.position.set(0, 1.16, 0)
    lintel.castShadow = true
    const lintelCap = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(1.48, 0.07, 0.38)), matRuinsTrim)
    lintelCap.position.set(0, 1.29, 0)
    const crystal = new THREE.Mesh(trackGeo(new THREE.OctahedronGeometry(0.22, 0)), matCrystal)
    crystal.position.set(0, 0.65, 0)
    const crystalRing = new THREE.Mesh(
      trackGeo(new THREE.TorusGeometry(0.34, 0.025, 8, 28)),
      trackMat(new THREE.MeshStandardMaterial({ color: 0xf5b762, metalness: 0.85, roughness: 0.22 }))
    )
    crystalRing.position.set(0, 0.65, 0)
    portalGroup.add(pLeft, pLeftPed, pRight, pRightPed, lintel, lintelCap, crystal, crystalRing)
    scene.add(portalGroup)

    // 7. Wooden Cove Pier + Sculpted Tapered Sailboat
    const matWood = trackMat(new THREE.MeshStandardMaterial({ color: 0x734b30, roughness: 0.88 }), true)
    const pier = new THREE.Group()
    pier.position.set(1.85, 0.14, 1.68)
    pier.rotation.y = 0.74
    const plankGeo = trackGeo(new THREE.BoxGeometry(0.46, 0.05, 0.15))
    for (let p = 0; p < 6; p++) {
      const plank = new THREE.Mesh(plankGeo, matWood)
      plank.position.set(0, 0, p * 0.2)
      plank.castShadow = true
      pier.add(plank)
    }
    const postGeo = trackGeo(new THREE.CylinderGeometry(0.032, 0.038, 0.45, 6))
    for (const px of [-0.19, 0.19]) {
      for (const pz of [0.1, 0.92]) {
        const post = new THREE.Mesh(postGeo, matWood)
        post.position.set(px, -0.14, pz)
        pier.add(post)
      }
    }
    scene.add(pier)

    const boat = new THREE.Group()
    boat.position.set(3.38, 0.04, 2.75)
    boat.rotation.y = -0.65
    const hullShape = new THREE.Shape()
    hullShape.moveTo(0, 0.48)
    hullShape.quadraticCurveTo(0.22, 0.15, 0.18, -0.36)
    hullShape.lineTo(-0.18, -0.36)
    hullShape.quadraticCurveTo(-0.22, 0.15, 0, 0.48)
    const hullGeo = trackGeo(new THREE.ExtrudeGeometry(hullShape, {
      depth: 0.13,
      bevelEnabled: true,
      bevelSize: 0.025,
      bevelThickness: 0.025,
      bevelSegments: 2,
    }))
    hullGeo.rotateX(Math.PI / 2)
    const hull = new THREE.Mesh(hullGeo, matRoof)
    hull.position.y = 0.11
    hull.castShadow = true
    const deck = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.24, 0.04, 0.42)), matWood)
    deck.position.set(0, 0.13, -0.05)
    const mast = new THREE.Mesh(trackGeo(new THREE.CylinderGeometry(0.016, 0.02, 0.82, 6)), matWood)
    mast.position.set(0, 0.48, 0.04)
    const sailShape = new THREE.Shape()
    sailShape.moveTo(0, 0)
    sailShape.quadraticCurveTo(0.24, 0.16, 0.44, 0.05)
    sailShape.lineTo(0, 0.68)
    sailShape.closePath()
    const sailMat = trackMat(new THREE.MeshStandardMaterial({ color: 0xf7efe0, roughness: 0.68, side: THREE.DoubleSide }))
    const mainSail = new THREE.Mesh(trackGeo(new THREE.ShapeGeometry(sailShape)), sailMat)
    mainSail.position.set(0.02, 0.18, 0.04)
    mainSail.rotation.y = Math.PI / 2
    boat.add(hull, deck, mast, mainSail)
    scene.add(boat)

    // 8. Stylized Miniature Biplane / Sky-Glider + 5 Glowing Checkpoint Rings
    const glider = new THREE.Group()
    const matPlaneBody = trackMat(new THREE.MeshStandardMaterial({ color: 0xf0e9dc, roughness: 0.36, metalness: 0.14 }), true)
    const matPlaneAccent = trackMat(new THREE.MeshStandardMaterial({ color: 0xea6725, roughness: 0.34, metalness: 0.18 }), true)
    const fuselage = new THREE.Mesh(trackGeo(new THREE.ConeGeometry(0.11, 0.66, 8)), matPlaneBody)
    fuselage.rotation.x = Math.PI / 2
    const cockpit = new THREE.Mesh(trackGeo(new THREE.SphereGeometry(0.08, 10, 8)), matIron)
    cockpit.position.set(0, 0.06, -0.02)
    const wingTop = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.86, 0.028, 0.18)), matPlaneAccent)
    wingTop.position.set(0, 0.07, 0.06)
    const wingBot = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.7, 0.024, 0.15)), matPlaneBody)
    wingBot.position.set(0, -0.04, 0.05)
    const tailWing = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.32, 0.022, 0.1)), matPlaneAccent)
    tailWing.position.set(0, 0.02, -0.26)
    const tailFin = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.024, 0.16, 0.12)), matPlaneAccent)
    tailFin.position.set(0, 0.09, -0.26)
    const propeller = new THREE.Mesh(trackGeo(new THREE.BoxGeometry(0.24, 0.03, 0.015)), matIron)
    propeller.position.set(0, 0, 0.34)
    glider.add(fuselage, cockpit, wingTop, wingBot, tailWing, tailFin, propeller)
    glider.traverse((o) => { if (o instanceof THREE.Mesh) o.castShadow = true })
    scene.add(glider)

    const trailCount = 26
    const trailGeo = trackGeo(new THREE.SphereGeometry(0.042, 6, 6))
    const trailMat = trackMat(new THREE.MeshBasicMaterial({
      color: 0xffd18c,
      transparent: true,
      opacity: 0.48,
    }))
    const trailInst = new THREE.InstancedMesh(trailGeo, trailMat, trailCount)
    const trailPoints: THREE.Vector3[] = Array.from({ length: trailCount }, () => new THREE.Vector3(0, -10, 0))
    let trailHead = 0
    let trailTimer = 0
    scene.add(trailInst)

    const flightPos = (t: number, out: THREE.Vector3) => {
      const rx = 4.2 + Math.sin(t * 2) * 0.5
      const rz = 3.7 + Math.cos(t * 2) * 0.45
      out.set(
        Math.cos(t) * rx,
        2.35 + Math.sin(t * 2.0 + 0.6) * 0.68,
        Math.sin(t) * rz,
      )
      return out
    }

    const ringGeo = trackGeo(new THREE.TorusGeometry(0.48, 0.04, 10, 28))
    const rings: Array<{ mesh: THREE.Mesh; mat: THREE.MeshStandardMaterial; angle: number; flash: number }> = []
    const tmpNext = new THREE.Vector3()
    const tmpCurr = new THREE.Vector3()
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 + 0.3
      const rMat = trackMat(new THREE.MeshStandardMaterial({
        color: 0xffc86b,
        emissive: new THREE.Color(0xf59e42),
        emissiveIntensity: 0.72,
        metalness: 0.72,
        roughness: 0.22,
      }))
      const rMesh = new THREE.Mesh(ringGeo, rMat)
      flightPos(a, tmpCurr)
      flightPos(a + 0.05, tmpNext)
      rMesh.position.copy(tmpCurr)
      rMesh.lookAt(tmpNext)
      scene.add(rMesh)
      rings.push({ mesh: rMesh, mat: rMat, angle: a, flash: 0 })
    }

    // 9. Distant Horizon Cloud Clusters (radius 24-35 so they NEVER pass in front of the camera!)
    const cloudMat = trackMat(new THREE.MeshStandardMaterial({
      color: 0xf7cbb0,
      roughness: 0.94,
      metalness: 0,
      flatShading: true,
    }), true)
    const cloudPuffGeo = trackGeo(new THREE.IcosahedronGeometry(1, 1))
    const clouds: Array<{ group: THREE.Group; radius: number; angle: number; speed: number; y: number }> = []
    for (let c = 0; c < 8; c++) {
      const cg = new THREE.Group()
      const puffs = 3 + (c % 2)
      for (let k = 0; k < puffs; k++) {
        const puff = new THREE.Mesh(cloudPuffGeo, cloudMat)
        const scP = (0.78 + (k === 1 ? 0.36 : 0.08)) * (0.85 + (c % 3) * 0.22)
        puff.scale.set(scP * 1.55, scP * 0.62, scP * 0.95)
        puff.position.set((k - (puffs - 1) * 0.5) * 1.15, (k === 1 ? 0.24 : 0), (k % 2) * 0.25)
        cg.add(puff)
      }
      const ang = (c / 8) * Math.PI * 2 + 0.35
      const rad = 24 + (c % 3) * 5.2
      const cy = 6.2 + (c % 3) * 1.85
      cg.position.set(Math.cos(ang) * rad, cy, Math.sin(ang) * rad)
      scene.add(cg)
      clouds.push({ group: cg, radius: rad, angle: ang, speed: 0.015 + (c % 3) * 0.005, y: cy })
    }

    // 10. Floating Warm Fireflies / Atmospheric Motes
    const moteCount = 48
    const motePos = new Float32Array(moteCount * 3)
    const moteSeeds = new Float32Array(moteCount * 3)
    for (let i = 0; i < moteCount; i++) {
      const a = Math.random() * Math.PI * 2
      const r = 0.7 + Math.random() * 4.6
      motePos[i * 3] = Math.cos(a) * r
      motePos[i * 3 + 1] = 0.65 + Math.random() * 2.9
      motePos[i * 3 + 2] = Math.sin(a) * r
      moteSeeds[i * 3] = a
      moteSeeds[i * 3 + 1] = r
      moteSeeds[i * 3 + 2] = Math.random() * Math.PI * 2
    }
    const moteGeo = trackGeo(new THREE.BufferGeometry())
    moteGeo.setAttribute('position', new THREE.BufferAttribute(motePos, 3))
    const moteMat = trackMat(new THREE.PointsMaterial({
      color: 0xffe4a3,
      size: 0.095,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }))
    scene.add(new THREE.Points(moteGeo, moteMat))

    // Cinematic low-horizon orbit camera so sun, sky, clouds, and island all shine!
    let azimuth = 0.72
    let elevation = 0.24
    let targetAzimuth = 0.72
    let targetElevation = 0.24
    let dragging = false
    let downX = 0
    let downY = 0
    let lastX = 0
    let lastY = 0
    let flightT = 0.4
    let boostTimer = 0
    let lastRingIdx = -1

    const raycaster = new THREE.Raycaster()
    const pointerNdc = new THREE.Vector2()
    const waterPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)
    const hitPoint = new THREE.Vector3()
    const gliderPos = new THREE.Vector3()
    const gliderAhead = new THREE.Vector3()
    const gliderAhead2 = new THREE.Vector3()

    const onPointerDown = (e: PointerEvent) => {
      dragging = true
      downX = lastX = e.clientX
      downY = lastY = e.clientY
      renderer.domElement.style.cursor = 'grabbing'
      try { renderer.domElement.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    }

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging) return
      const dx = e.clientX - lastX
      const dy = e.clientY - lastY
      lastX = e.clientX
      lastY = e.clientY
      targetAzimuth -= dx * 0.0075
      targetElevation = Math.max(0.14, Math.min(0.88, targetElevation + dy * 0.005))
    }

    const onPointerUp = (e: PointerEvent) => {
      if (!dragging) return
      const moved = Math.hypot(e.clientX - downX, e.clientY - downY)
      dragging = false
      renderer.domElement.style.cursor = 'grab'
      try { renderer.domElement.releasePointerCapture(e.pointerId) } catch { /* ignore */ }

      if (moved < 6) {
        const rect = renderer.domElement.getBoundingClientRect()
        pointerNdc.x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1
        pointerNdc.y = -((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 + 1
        raycaster.setFromCamera(pointerNdc, camera)
        if (raycaster.ray.intersectPlane(waterPlane, hitPoint)) {
          waterUniforms.uRippleCenter.value.set(hitPoint.x, hitPoint.z)
          waterUniforms.uRippleAge.value = 0
        }
        boostTimer = 1.6
      }
    }

    const onPointerCancel = (e: PointerEvent) => {
      if (!dragging) return
      dragging = false
      renderer.domElement.style.cursor = 'grab'
      try { renderer.domElement.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    }

    let contextLost = false
    const onContextLost = (e: Event) => {
      e.preventDefault()
      contextLost = true
      setWebglFailed(true)
    }

    const onContextRestored = () => {
      contextLost = false
      setWebglFailed(false)
    }

    renderer.domElement.addEventListener('pointerdown', onPointerDown)
    renderer.domElement.addEventListener('webglcontextlost', onContextLost)
    renderer.domElement.addEventListener('webglcontextrestored', onContextRestored)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerCancel)

    const applyMood = (nextMood: TimeMood) => {
      const m = MOODS[nextMood]
      skyUniforms.uTopColor.value.setHex(m.skyTop)
      skyUniforms.uMidColor.value.setHex(m.skyMid)
      skyUniforms.uHorizonColor.value.setHex(m.skyHorizon)
      skyUniforms.uSunColor.value.setHex(m.sunColor)
      skyUniforms.uSunDir.value.set(...m.sunDir).normalize()
      skyUniforms.uStarStrength.value = m.starStrength

      waterUniforms.uDeepColor.value.setHex(m.waterDeep)
      waterUniforms.uShallowColor.value.setHex(m.waterShallow)
      waterUniforms.uFoamColor.value.setHex(m.foamColor)
      waterUniforms.uSkyHorizon.value.setHex(m.skyHorizon)
      waterUniforms.uSunColor.value.setHex(m.sunColor)
      waterUniforms.uSunDir.value.set(...m.sunDir).normalize()

      scene.fog = new THREE.FogExp2(m.fogColor, m.fogDensity)
      keyLight.color.setHex(m.keyColor)
      keyLight.intensity = m.keyIntensity
      keyLight.position.set(m.sunDir[0] * 18, m.sunDir[1] * 22 + 5, m.sunDir[2] * 18)
      hemiLight.color.setHex(m.hemiSky)
      hemiLight.groundColor.setHex(m.hemiGround)
      hemiLight.intensity = m.hemiIntensity
      rimLight.color.setHex(m.rimColor)
      rimLight.intensity = m.rimIntensity
      matLantern.emissiveIntensity = m.beaconIntensity
      beaconPoint.intensity = m.beaconIntensity * 1.2
      beamMat.opacity = nextMood === 'night' ? 0.16 : nextMood === 'sunset' ? 0.095 : 0.03
      cloudMat.color.setHex(nextMood === 'night' ? 0x2c3d59 : nextMood === 'sunset' ? 0xf7cbb0 : 0xffffff)
      renderer.toneMappingExposure = m.exposure
    }

    const applyWireframe = (isWire: boolean) => {
      wireMaterials.forEach((mat) => { mat.wireframe = isWire })
    }

    hooksRef.current = {
      applyMood,
      applyWireframe,
      triggerBoost: () => {
        boostTimer = 2.2
        waterUniforms.uRippleCenter.value.set(0, 0)
        waterUniforms.uRippleAge.value = 0
      },
    }
    applyWireframe(wireRef.current)

    const resizeObs = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = Math.max(260, Math.round(entry.contentRect.width))
        const h = Math.max(260, Math.round(entry.contentRect.height))
        camera.aspect = w / h
        camera.updateProjectionMatrix()
        renderer.setSize(w, h, false)
      }
    })
    resizeObs.observe(container)

    let isVisible = true
    const interObs = new IntersectionObserver(
      (entries) => { isVisible = entries[0]?.isIntersecting ?? true },
      { threshold: 0.05 }
    )
    interObs.observe(container)

    let rafId = 0
    let prevNow = performance.now()
    let elapsed = 0
    let fpsFrames = 0
    let fpsLast = prevNow

    const prefersReducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick)
      if (contextLost || !isVisible || document.hidden) {
        prevNow = now
        fpsFrames = 0
        fpsLast = now
        return
      }
      const rawMs = now - prevNow
      if (rawMs > 250) {
        fpsFrames = 0
        fpsLast = now
      }
      const dt = Math.min(0.05, Math.max(0.001, rawMs / 1000)) * (prefersReducedMotion ? 0.25 : 1)
      prevNow = now
      elapsed += dt

      fpsFrames++
      if (now - fpsLast >= 750 && fpsFrames >= 4) {
        setFps(Math.max(24, Math.min(120, Math.round((fpsFrames * 1000) / (now - fpsLast)))))
        fpsFrames = 0
        fpsLast = now
      }

      if (!dragging) targetAzimuth += dt * 0.09
      azimuth += (targetAzimuth - azimuth) * Math.min(1, dt * 6)
      elevation += (targetElevation - elevation) * Math.min(1, dt * 6)

      const dist = camera.aspect < 0.95 ? 13.5 : 11.4
      camera.position.set(
        Math.cos(azimuth) * Math.cos(elevation) * dist,
        Math.sin(elevation) * dist + 0.95,
        Math.sin(azimuth) * Math.cos(elevation) * dist,
      )
      camera.lookAt(lookTarget)

      skyUniforms.uTime.value = elapsed
      waterUniforms.uTime.value = elapsed
      if (waterUniforms.uRippleAge.value < 5) waterUniforms.uRippleAge.value += dt

      beamGroup.rotation.y += dt * 0.85
      crystal.rotation.y += dt * 1.15
      crystal.position.y = 0.65 + Math.sin(elapsed * 2.2) * 0.08
      crystalRing.rotation.x = elapsed * 0.9
      crystalRing.rotation.y = elapsed * 0.6
      boat.position.y = 0.04 + Math.sin(elapsed * 2.0) * 0.035
      boat.rotation.z = Math.sin(elapsed * 1.7) * 0.07
      boat.rotation.x = Math.cos(elapsed * 1.4) * 0.045

      if (boostTimer > 0) boostTimer = Math.max(0, boostTimer - dt)
      const speedMult = boostTimer > 0 ? 1.85 : 1.0
      flightT += dt * 0.62 * speedMult
      flightPos(flightT, gliderPos)
      flightPos(flightT + 0.06, gliderAhead)
      flightPos(flightT + 0.14, gliderAhead2)
      glider.position.copy(gliderPos)
      glider.lookAt(gliderAhead)
      const turnBank = (gliderAhead2.x - gliderAhead.x) * 0.12
      glider.rotateZ(0.32 + turnBank + (boostTimer > 0 ? Math.sin(elapsed * 14) * 0.28 : 0))
      propeller.rotation.z += dt * (boostTimer > 0 ? 48 : 26)

      trailTimer += dt
      if (trailTimer >= 0.032) {
        trailTimer = 0
        trailPoints[trailHead].copy(gliderPos)
        trailHead = (trailHead + 1) % trailCount
      }
      for (let i = 0; i < trailCount; i++) {
        const age = (trailHead - 1 - i + trailCount) % trailCount
        const s = Math.max(0.05, 1 - age / trailCount) * (boostTimer > 0 ? 1.35 : 0.85)
        dummy.position.copy(trailPoints[i])
        dummy.rotation.set(0, 0, 0)
        dummy.scale.setScalar(s)
        dummy.updateMatrix()
        trailInst.setMatrixAt(i, dummy.matrix)
      }
      trailInst.instanceMatrix.needsUpdate = true

      rings.forEach((r, idx) => {
        const d = gliderPos.distanceTo(r.mesh.position)
        if (d < 0.72 && lastRingIdx !== idx) {
          lastRingIdx = idx
          r.flash = 1.0
          setRingsCleared((prev) => prev + 1)
        }
        if (r.flash > 0) r.flash = Math.max(0, r.flash - dt * 1.8)
        r.mesh.rotation.z += dt * (0.9 + r.flash * 4.5)
        r.mesh.scale.setScalar(1 + r.flash * 0.24)
        r.mat.emissiveIntensity = 0.72 + r.flash * 2.4
      })

      clouds.forEach((c) => {
        c.angle += dt * c.speed
        c.group.position.set(
          Math.cos(c.angle) * c.radius,
          c.y + Math.sin(elapsed * 0.5 + c.radius) * 0.2,
          Math.sin(c.angle) * c.radius,
        )
        c.group.lookAt(0, c.y, 0)
      })

      const mp = moteGeo.attributes.position as THREE.BufferAttribute
      for (let i = 0; i < moteCount; i++) {
        const a0 = moteSeeds[i * 3] + elapsed * 0.12
        const r0 = moteSeeds[i * 3 + 1]
        const ph = moteSeeds[i * 3 + 2]
        mp.setXYZ(i, Math.cos(a0) * r0, 0.95 + ((elapsed * 0.22 + ph) % 2.8), Math.sin(a0) * r0)
      }
      mp.needsUpdate = true

      renderer.render(scene, camera)
    }

    rafId = requestAnimationFrame(tick)

    return () => {
      cancelAnimationFrame(rafId)
      resizeObs.disconnect()
      interObs.disconnect()
      renderer.domElement.removeEventListener('pointerdown', onPointerDown)
      renderer.domElement.removeEventListener('webglcontextlost', onContextLost)
      renderer.domElement.removeEventListener('webglcontextrestored', onContextRestored)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerCancel)
      scene.traverse((obj) => {
        if ((obj as THREE.InstancedMesh).isInstancedMesh) {
          ;(obj as THREE.InstancedMesh).dispose()
        }
      })
      keyLight.shadow?.map?.dispose()
      geometries.forEach((g) => g.dispose())
      materials.forEach((m) => m.dispose())
      envTarget.dispose()
      roomEnv.dispose()
      pmrem.dispose()
      renderer.dispose()
      container.innerHTML = ''
    }
  }, [])

  return (
    <div className="lp-3d-frame">
      <div ref={hostRef} className="lp-3d-mount" aria-label="Interactive 3D archipelago game world rendered in Three.js" />
      {webglFailed && (
        <div className="lp-3d-fallback">
          <div className="lp-3d-fallback-title">Interactive Three.js WebGL2 World</div>
          <p>Enable hardware WebGL in your browser to explore the live 3D archipelago.</p>
        </div>
      )}

      <div className="lp-3d-hud-top">
        <div className="lp-3d-badge">
          <span className="lp-live-dot" />
          <span>Three.js r187 · {fps} FPS</span>
          {ringsCleared > 0 && <span className="lp-3d-rings">Rings {ringsCleared}</span>}
        </div>
        <div className="lp-3d-top-actions">
          <button
            type="button"
            className={`lp-3d-chip ${wireframe ? 'active' : ''}`}
            onClick={() => setWireframe((w) => !w)}
            title="Toggle real-time 3D wireframe mesh view"
          >
            <Grid3x3 size={12} />
            <span>Wireframe</span>
          </button>
          <button
            type="button"
            className="lp-3d-chip lp-3d-chip-boost"
            onClick={() => hooksRef.current.triggerBoost?.()}
            title="Boost glider & ripple ocean"
          >
            <Sparkles size={12} />
            <span>Boost</span>
          </button>
        </div>
      </div>

      <div className="lp-3d-hud-bottom">
        <div className="lp-3d-mood-group" role="group" aria-label="3D world lighting preset">
          <button
            type="button"
            className={`lp-3d-mood-btn ${mood === 'sunset' ? 'active' : ''}`}
            onClick={() => setMood('sunset')}
          >
            <Sunset size={12} />
            <span>Sunset</span>
          </button>
          <button
            type="button"
            className={`lp-3d-mood-btn ${mood === 'day' ? 'active' : ''}`}
            onClick={() => setMood('day')}
          >
            <Sun size={12} />
            <span>Day</span>
          </button>
          <button
            type="button"
            className={`lp-3d-mood-btn ${mood === 'night' ? 'active' : ''}`}
            onClick={() => setMood('night')}
          >
            <Moon size={12} />
            <span>Night</span>
          </button>
        </div>
        <div className="lp-3d-hint">Drag to orbit · Tap ocean to ripple</div>
      </div>
    </div>
  )
}
