// The 3D studio's viewport: one three.js renderer per viewer, drawing only when something changed (orbiting, a setting,
// a playing animation or the turntable) — at rest it costs nothing, and it rests while the window is idle.
// Models stand on the floor, centred; the camera frames them. Views: textured (PBR as baked), clay, normals, wireframe.
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { SplatObject } from './splat'
import { parseDotSplat, parseSplatPly } from './splat-data'

export type ViewMode = 'textured' | 'clay' | 'normals' | 'wireframe'
export type Lighting = 'studio' | 'soft' | 'dramatic' | 'night'

export interface ModelStats {
  vertices: number
  triangles: number
  meshes: number
  materials: number
  textures: { name: string; size: string }[]
  /** Bounding box size in model units (x, y, z). */
  size: [number, number, number]
  bones: number
  animations: number
  /** Gaussians, when it's a splat (no vertices or triangles then). */
  splats: number
}

export interface LoadedModel {
  root: THREE.Object3D
  clips: THREE.AnimationClip[]
  /** Set when the file is a Gaussian splat: no surface to shade, clean or rig. */
  splat?: SplatObject
}

/** A model file → three.js objects (GLB / glTF keep materials, rigs and animations). */
export async function loadModel(url: string, ext: string): Promise<LoadedModel> {
  const e = ext.replace(/^\./, '').toLowerCase()
  if (e === 'glb' || e === 'gltf') {
    const g = await new GLTFLoader().loadAsync(url)
    return { root: g.scene, clips: g.animations }
  }
  if (e === 'fbx') {
    const g = await new FBXLoader().loadAsync(url)
    return { root: g, clips: g.animations ?? [] }
  }
  if (e === 'obj') return { root: await new OBJLoader().loadAsync(url), clips: [] }
  let geo: THREE.BufferGeometry
  if (e === 'stl') geo = await new STLLoader().loadAsync(url)
  else {
    const bytes = await (await fetch(url)).arrayBuffer()
    // a .ply is a Gaussian splat when it has their properties, else a mesh or point cloud
    const data = e === 'splat' ? parseDotSplat(bytes) : parseSplatPly(bytes)
    if (data) {
      const splat = new SplatObject(data)
      return { root: splat, clips: [], splat }
    }
    geo = new PLYLoader().parse(bytes)
  }
  geo.computeVertexNormals()
  const hasColours = !!geo.getAttribute('color')
  return { root: new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: hasColours ? 0xffffff : 0xb8b4bf, vertexColors: hasColours, roughness: 0.7 })), clips: [] }
}

const LIGHTING: Record<Lighting, { env: number; key: number; fill: number; rim: number; hemi: number; exposure: number; keyColor: number; rimColor: number }> = {
  studio: { env: 0.9, key: 2.2, fill: 0.6, rim: 1.4, hemi: 0.35, exposure: 1, keyColor: 0xfff4ea, rimColor: 0xd8e4ff },
  soft: { env: 1.25, key: 0.9, fill: 0.7, rim: 0.4, hemi: 0.6, exposure: 1.05, keyColor: 0xffffff, rimColor: 0xffffff },
  dramatic: { env: 0.25, key: 3.4, fill: 0.08, rim: 2.6, hemi: 0.05, exposure: 0.95, keyColor: 0xffe2c4, rimColor: 0x9fb8ff },
  night: { env: 0.18, key: 0.9, fill: 0.15, rim: 2.2, hemi: 0.12, exposure: 0.9, keyColor: 0xb9c8ff, rimColor: 0x7aa2ff }
}

const isMesh = (o: THREE.Object3D): o is THREE.Mesh => (o as THREE.Mesh).isMesh === true && !o.userData.stitchHelper

export class Viewer {
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000)
  readonly controls: OrbitControls
  /** Holds the model (normalised to stand on the floor, centred). */
  readonly stage = new THREE.Group()
  model: THREE.Object3D | null = null
  clips: THREE.AnimationClip[] = []
  mixer: THREE.AnimationMixer | null = null
  /** Called after every frame drawn (the rig step draws its handles from it). */
  onFrame?: (dt: number) => void

  private readonly key = new THREE.DirectionalLight(0xffffff, 2)
  private readonly fill = new THREE.DirectionalLight(0xffffff, 0.6)
  private readonly rim = new THREE.DirectionalLight(0xffffff, 1.4)
  private readonly hemi = new THREE.HemisphereLight(0xffffff, 0x222033, 0.35)
  private readonly floor: THREE.Mesh
  private grid: THREE.GridHelper | null = null
  private readonly pmrem: THREE.PMREMGenerator
  private envTexture: THREE.Texture | null = null
  private originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>()
  private overlays: THREE.Object3D[] = []
  private mode: ViewMode = 'textured'
  private wire = false
  private xray = false
  private turntable = false
  private playing = false
  private raf = 0
  private dirty = true
  private paused = false
  private last = 0
  private disposed = false
  private accent = new THREE.Color('#ff7a59')
  private lineColor = new THREE.Color('#ffffff')

  constructor(readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    this.renderer.setClearColor(0x000000, 0)
    this.renderer.toneMapping = THREE.NeutralToneMapping
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.type = THREE.PCFShadowMap
    this.pmrem = new THREE.PMREMGenerator(this.renderer)
    this.envTexture = this.pmrem.fromScene(new RoomEnvironment(), 0.04).texture
    this.scene.environment = this.envTexture

    this.camera.position.set(1.6, 1.1, 2.4)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.09
    this.controls.screenSpacePanning = true
    this.controls.addEventListener('change', () => this.requestRender())

    this.key.position.set(2.5, 4, 3)
    this.key.castShadow = true
    this.key.shadow.mapSize.set(2048, 2048)
    this.key.shadow.bias = -0.0004
    this.key.shadow.normalBias = 0.02
    this.key.shadow.radius = 5
    this.fill.position.set(-3, 1.5, 2)
    this.rim.position.set(-1.5, 2.5, -3.5)
    this.scene.add(this.key, this.key.target, this.fill, this.rim, this.hemi, this.stage)

    // a soft shadow on an invisible floor, so the model sits on the page's own backdrop
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.32 }))
    this.floor.rotation.x = -Math.PI / 2
    this.floor.receiveShadow = true
    this.scene.add(this.floor)
    this.setGrid(true)
    this.setLighting('studio')
    this.requestRender()
  }

  /** The theme's accent and line colours (for the grid, wireframe and handles). */
  setTheme(accent: string, line: string): void {
    try {
      this.accent = new THREE.Color(accent)
      this.lineColor = new THREE.Color(line)
    } catch {
      // a colour three can't parse (color-mix…): keep the last
    }
    if (this.grid) this.setGrid(true)
    if (this.mode === 'wireframe' || this.wire) this.applyMode()
    this.requestRender()
  }

  /** Show a model (`keep`: the one shown before is only taken off, not freed — the rig step reuses its materials). */
  setModel(m: LoadedModel | null, opts: { keep?: boolean } = {}): void {
    this.clearModel(!opts.keep)
    if (!m) return this.requestRender()
    const root = m.root
    root.traverse((o) => {
      if (isMesh(o)) {
        o.castShadow = true
        o.receiveShadow = true
        // a model seen from inside or with flipped faces still shows
        for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
          if (!mat) continue
          mat.side = THREE.DoubleSide
          // unlit colours (a splat's mesh) are the colours to show, like the splat's: no exposure or tone curve on them
          if ((mat as THREE.MeshBasicMaterial).isMeshBasicMaterial) mat.toneMapped = false
        }
      }
    })
    if (m.splat) m.splat.onSorted = () => this.requestRender()
    this.stage.add(root)
    this.model = root
    this.clips = m.clips
    this.mixer = m.clips.length ? new THREE.AnimationMixer(root) : null
    this.placeOnFloor()
    this.applyMode()
    this.frame()
  }

  /** Centre the model on x/z and stand it on y = 0 (the stage moves, the model keeps its own transform). */
  placeOnFloor(): void {
    if (!this.model) return
    this.stage.position.set(0, 0, 0)
    this.stage.updateMatrixWorld(true)
    const box = new THREE.Box3().setFromObject(this.model)
    if (box.isEmpty()) return
    const c = box.getCenter(new THREE.Vector3())
    this.stage.position.set(-c.x, -box.min.y, -c.z)
    this.stage.updateMatrixWorld(true)
    this.fitShadow()
  }

  /** Frame the camera on the model (keeping the direction it looks from). */
  frame(from?: THREE.Vector3): void {
    const box = this.bounds()
    const size = box.getSize(new THREE.Vector3())
    const centre = box.getCenter(new THREE.Vector3())
    const radius = Math.max(size.length() / 2, 0.05)
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05
    const dir = (from ?? this.camera.position.clone().sub(this.controls.target)).normalize()
    if (dir.lengthSq() < 1e-6) dir.set(0.55, 0.35, 0.76).normalize()
    this.controls.target.copy(centre)
    this.camera.position.copy(centre).addScaledVector(dir, dist)
    this.camera.near = Math.max(dist / 200, 0.001)
    this.camera.far = dist * 50
    this.camera.updateProjectionMatrix()
    this.controls.update()
    this.requestRender()
  }

  /** Views from the front / side / top / three-quarter. */
  view(which: 'front' | 'back' | 'left' | 'right' | 'top' | 'three'): void {
    const d = { front: [0, 0.08, 1], back: [0, 0.08, -1], left: [-1, 0.08, 0], right: [1, 0.08, 0], top: [0, 1, 0.0001], three: [0.55, 0.35, 0.76] }[which]
    this.frame(new THREE.Vector3(...d).normalize())
  }

  bounds(): THREE.Box3 {
    const box = new THREE.Box3()
    if (this.model) box.setFromObject(this.model)
    if (box.isEmpty()) box.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5))
    return box
  }

  private fitShadow(): void {
    const box = this.bounds()
    const r = Math.max(box.getSize(new THREE.Vector3()).length(), 0.1)
    const cam = this.key.shadow.camera
    cam.left = -r
    cam.right = r
    cam.top = r
    cam.bottom = -r
    cam.near = 0.01
    cam.far = r * 8
    cam.updateProjectionMatrix()
    const c = box.getCenter(new THREE.Vector3())
    this.key.target.position.copy(c)
    this.key.position.copy(c).add(new THREE.Vector3(2.5, 4, 3).normalize().multiplyScalar(r * 3))
    if (this.grid) this.grid.scale.setScalar(Math.max(r, 0.3))
  }

  setMode(mode: ViewMode): void {
    this.mode = mode
    this.applyMode()
  }

  /** See-through clay (placing a skeleton's joints inside the model). */
  setXray(on: boolean): void {
    this.xray = on
    this.applyMode()
  }

  /** The model's geometry changed in place (the clean-up): overlays drawn again, stood on the floor, one frame. */
  refreshGeometry(): void {
    this.applyMode()
    this.placeOnFloor()
    this.requestRender()
  }

  /** Wireframe over the shaded model. */
  setWireOverlay(on: boolean): void {
    this.wire = on
    this.applyMode()
  }

  private applyMode(): void {
    for (const o of this.overlays) {
      o.parent?.remove(o)
      ;((o as THREE.LineSegments).geometry as THREE.BufferGeometry | undefined)?.dispose()
    }
    this.overlays = []
    if (!this.model) return
    this.model.traverse((o) => {
      if (!isMesh(o)) return
      if (!this.originals.has(o)) this.originals.set(o, o.material)
      const orig = this.originals.get(o)!
      const vertexColors = !!o.geometry.getAttribute('color') && (Array.isArray(orig) ? orig : [orig]).some((m) => (m as THREE.MeshStandardMaterial).vertexColors)
      o.material = this.xray ? this.modeMaterial('xray') : this.mode === 'textured' ? orig : this.modeMaterial(this.mode)
      if (vertexColors && this.mode === 'textured' && !this.xray) o.material = orig
      if (this.wire && this.mode !== 'wireframe' && !(o as THREE.SkinnedMesh).isSkinnedMesh) {
        const lines = new THREE.LineSegments(new THREE.WireframeGeometry(o.geometry), new THREE.LineBasicMaterial({ color: this.accent, transparent: true, opacity: 0.28 }))
        lines.raycast = () => {}
        o.add(lines)
        this.overlays.push(lines)
      }
    })
    this.requestRender()
  }

  private readonly modeMats = new Map<string, THREE.Material>()
  /** One material per view mode, made once (the wire one follows the accent). */
  private modeMaterial(mode: 'clay' | 'normals' | 'wireframe' | 'xray'): THREE.Material {
    let m = this.modeMats.get(mode)
    if (!m) {
      m =
        mode === 'clay'
          ? new THREE.MeshStandardMaterial({ color: 0xc8c3cc, roughness: 0.62, metalness: 0, side: THREE.DoubleSide })
          : mode === 'xray'
            ? new THREE.MeshStandardMaterial({ color: 0xc8c3cc, roughness: 0.62, metalness: 0, side: THREE.DoubleSide, transparent: true, opacity: 0.38, depthWrite: false })
            : mode === 'normals'
              ? new THREE.MeshNormalMaterial({ side: THREE.DoubleSide })
              : new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.85 })
      this.modeMats.set(mode, m)
    }
    if (mode === 'wireframe') (m as THREE.MeshBasicMaterial).color.copy(this.accent)
    return m
  }

  setLighting(l: Lighting): void {
    const s = LIGHTING[l]
    this.scene.environmentIntensity = s.env
    this.key.intensity = s.key
    this.key.color.set(s.keyColor)
    this.fill.intensity = s.fill
    this.rim.intensity = s.rim
    this.rim.color.set(s.rimColor)
    this.hemi.intensity = s.hemi
    this.renderer.toneMappingExposure = s.exposure
    this.requestRender()
  }

  setExposure(v: number): void {
    this.renderer.toneMappingExposure = v
    this.requestRender()
  }

  setShadow(on: boolean): void {
    this.floor.visible = on
    this.requestRender()
  }

  setGrid(on: boolean): void {
    if (this.grid) {
      this.scene.remove(this.grid)
      this.grid.geometry.dispose()
      ;(this.grid.material as THREE.Material).dispose()
      this.grid = null
    }
    if (on) {
      this.grid = new THREE.GridHelper(4, 16, this.accent, this.lineColor)
      const m = this.grid.material as THREE.LineBasicMaterial
      m.transparent = true
      m.opacity = 0.16
      m.depthWrite = false
      this.scene.add(this.grid)
      this.fitShadow()
    }
    this.requestRender()
  }

  setTurntable(on: boolean): void {
    this.turntable = on
    this.controls.autoRotate = on
    this.controls.autoRotateSpeed = 1.6
    this.requestRender()
  }

  /** Play an animation clip of the model (or stop with null). */
  play(clip: THREE.AnimationClip | null, opts: { loop?: boolean; speed?: number } = {}): THREE.AnimationAction | null {
    if (!this.model) return null
    this.mixer ??= new THREE.AnimationMixer(this.model)
    this.mixer.stopAllAction()
    this.playing = !!clip
    this.last = 0
    if (!clip) {
      this.resetPose()
      this.requestRender()
      return null
    }
    const action = this.mixer.clipAction(clip)
    action.setLoop(opts.loop === false ? THREE.LoopOnce : THREE.LoopRepeat, Infinity)
    action.clampWhenFinished = true
    action.timeScale = opts.speed ?? 1
    action.reset().play()
    this.requestRender()
    return action
  }

  setPlaying(on: boolean): void {
    this.playing = on && !!this.mixer
    this.last = 0
    this.requestRender()
  }

  isPlaying(): boolean {
    return this.playing
  }

  /** Bones back to their rest pose. */
  resetPose(): void {
    this.model?.traverse((o) => {
      const s = (o as THREE.SkinnedMesh).skeleton
      if ((o as THREE.SkinnedMesh).isSkinnedMesh && s) s.pose()
    })
  }

  stats(): ModelStats {
    let vertices = 0
    let triangles = 0
    let meshes = 0
    let bones = 0
    const materials = new Set<THREE.Material>()
    const textures = new Map<string, string>()
    this.model?.traverse((o) => {
      if (isMesh(o)) {
        meshes++
        const g = o.geometry
        vertices += g.getAttribute('position')?.count ?? 0
        triangles += g.index ? g.index.count / 3 : (g.getAttribute('position')?.count ?? 0) / 3
        const mats = this.originals.get(o) ?? o.material
        for (const m of Array.isArray(mats) ? mats : [mats]) {
          materials.add(m)
          for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const) {
            const t = (m as THREE.MeshStandardMaterial)[key]
            const img = t?.image as { width?: number; height?: number } | undefined
            if (t && img?.width) textures.set(`${key}:${t.uuid}`, `${img.width} × ${img.height}`)
          }
        }
        if ((o as THREE.SkinnedMesh).isSkinnedMesh) bones = Math.max(bones, (o as THREE.SkinnedMesh).skeleton?.bones.length ?? 0)
      }
    })
    const size = this.bounds().getSize(new THREE.Vector3())
    const NAMES: Record<string, string> = { map: 'Base colour', normalMap: 'Normal', roughnessMap: 'Roughness', metalnessMap: 'Metallic', aoMap: 'Occlusion', emissiveMap: 'Emissive' }
    return {
      vertices,
      triangles: Math.round(triangles),
      meshes,
      materials: materials.size,
      textures: [...textures].map(([k, s]) => ({ name: NAMES[k.split(':')[0]] ?? k, size: s })),
      size: [size.x, size.y, size.z],
      bones,
      animations: this.clips.length,
      splats: this.splat?.count ?? 0
    }
  }

  /** The model when it's a Gaussian splat. */
  get splat(): SplatObject | undefined {
    return this.model instanceof SplatObject ? this.model : undefined
  }

  /** A square PNG of the model from three-quarter front (the library's poster). */
  async poster(px = 512): Promise<Uint8Array> {
    const splat = this.splat
    // a splat's colours are display values already: an sRGB target would encode them a second time
    const target = new THREE.WebGLRenderTarget(px, px, { samples: 4, colorSpace: splat ? THREE.NoColorSpace : THREE.SRGBColorSpace })
    const cam = this.camera.clone()
    cam.aspect = 1
    const box = this.bounds()
    const centre = box.getCenter(new THREE.Vector3())
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.05)
    const dist = (radius / Math.sin(THREE.MathUtils.degToRad(cam.fov / 2))) * 0.92
    cam.position.copy(centre).addScaledVector(new THREE.Vector3(0.5, 0.28, 0.82).normalize(), dist)
    cam.lookAt(centre)
    cam.near = dist / 200
    cam.far = dist * 50
    cam.updateProjectionMatrix()
    const grid = this.grid?.visible
    if (this.grid) this.grid.visible = false
    const mode = this.mode
    const wire = this.wire
    if (mode !== 'textured' || wire) {
      this.mode = 'textured'
      this.wire = false
      this.applyMode()
    }
    cam.updateMatrixWorld(true)
    splat?.sortNow(cam)
    this.renderer.setRenderTarget(target)
    this.renderer.setClearColor(0x000000, 0)
    this.renderer.clear()
    this.renderer.render(this.scene, cam)
    const pixels = new Uint8Array(px * px * 4)
    this.renderer.readRenderTargetPixels(target, 0, 0, px, px, pixels)
    this.renderer.setRenderTarget(null)
    target.dispose()
    if (splat) {
      splat.sortNow(this.camera)
      // the render is premultiplied; a PNG isn't — soft edges would come out dark
      for (let i = 0; i < pixels.length; i += 4) {
        const a = pixels[i + 3]
        if (a === 0 || a === 255) continue
        for (let c = 0; c < 3; c++) pixels[i + c] = Math.min(255, Math.round((pixels[i + c] * 255) / a))
      }
    }
    if (this.grid) this.grid.visible = !!grid
    if (mode !== 'textured' || wire) {
      this.mode = mode
      this.wire = wire
      this.applyMode()
    }
    this.requestRender()
    // flip rows (GL reads bottom-up) into a canvas → PNG
    const canvas = document.createElement('canvas')
    canvas.width = px
    canvas.height = px
    const ctx = canvas.getContext('2d')!
    const img = ctx.createImageData(px, px)
    for (let y = 0; y < px; y++) img.data.set(pixels.subarray((px - 1 - y) * px * 4, (px - y) * px * 4), y * px * 4)
    ctx.putImageData(img, 0, 0)
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'))
    return new Uint8Array(await (blob ?? new Blob()).arrayBuffer())
  }

  /** The current view as a PNG (Save view to the library). */
  async snapshot(): Promise<Uint8Array> {
    this.render()
    const blob = await new Promise<Blob | null>((r) => this.canvas.toBlob(r, 'image/png'))
    return new Uint8Array(await (blob ?? new Blob()).arrayBuffer())
  }

  resize(w: number, h: number): void {
    if (w < 2 || h < 2) return
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
    this.requestRender()
  }

  /** Rest (the window is idle / hidden): no frames until it's back. */
  setPaused(p: boolean): void {
    this.paused = p
    if (!p) this.requestRender()
  }

  requestRender(): void {
    this.dirty = true
    if (!this.raf && !this.paused && !this.disposed) this.raf = requestAnimationFrame(this.loop)
  }

  // an arrow field: bound before the constructor's first requestRender
  private readonly loop = (now: number): void => {
    this.raf = 0
    if (this.disposed || this.paused) return
    const dt = Math.min((now - (this.last || now)) / 1000, 0.1)
    this.last = now
    const moving = this.controls.update() // damping / auto-rotate
    if (this.playing && this.mixer) {
      this.mixer.update(dt)
      this.dirty = true
    }
    if (this.dirty || moving) {
      this.dirty = false
      this.render()
      this.onFrame?.(dt)
    }
    // keep going while something moves (damping settles on its own; the turntable and animations run until stopped)
    // (a change event during controls.update() may have asked for the next frame already)
    if ((this.turntable || this.playing || moving) && !this.raf) this.raf = requestAnimationFrame(this.loop)
    else if (!this.raf) this.last = 0
  }

  render(): void {
    this.renderer.render(this.scene, this.camera)
  }

  private clearModel(free = true): void {
    this.mixer?.stopAllAction()
    this.mixer = null
    this.playing = false
    for (const o of this.overlays) o.parent?.remove(o)
    this.overlays = []
    if (this.model) {
      this.stage.remove(this.model)
      // put the materials back before letting go, so a kept model keeps its own
      for (const [mesh, mat] of this.originals) mesh.material = mat
      if (free) {
        disposeTree(this.model, this.originals)
        if (this.model instanceof SplatObject) this.model.dispose()
      }
    }
    this.originals = new Map()
    this.model = null
    this.clips = []
  }

  dispose(): void {
    this.disposed = true
    cancelAnimationFrame(this.raf)
    this.clearModel()
    this.controls.dispose()
    this.setGrid(false)
    this.floor.geometry.dispose()
    ;(this.floor.material as THREE.Material).dispose()
    for (const m of this.modeMats.values()) m.dispose()
    this.envTexture?.dispose()
    this.pmrem.dispose()
    this.renderer.dispose()
  }
}

/** Free a model's GPU buffers and textures (its original materials too, when a view mode swapped them). */
export function disposeTree(root: THREE.Object3D, originals?: Map<THREE.Mesh, THREE.Material | THREE.Material[]>): void {
  const mats = new Set<THREE.Material>()
  root.traverse((o) => {
    if (!isMesh(o)) return
    o.geometry?.dispose()
    for (const m of [o.material, originals?.get(o)].flat()) if (m) mats.add(m as THREE.Material)
  })
  for (const m of mats) {
    for (const v of Object.values(m)) if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose()
    m.dispose()
  }
}
