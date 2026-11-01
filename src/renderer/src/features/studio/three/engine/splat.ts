// A 3D Gaussian splat in the viewer: one screen-facing quad per Gaussian, stretched to where its ellipsoid lands on screen
// and drawn back to front. The Gaussians live in a float texture and only the draw order uploads when the view changes;
// the order comes from a worker, so nothing runs while the view is still. Three.js has no splats of its own.
import * as THREE from 'three'
import { SplatSorter, SPLAT_STRIDE, type SplatData } from './splat-data'

const TEX_WIDTH = 4096 // texels a row: a multiple of 4, so one Gaussian's four never straddle two rows

const VERTEX = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D splats;
uniform vec2 viewport;
in uint order;
out vec2 quad;
out vec4 colour;
void main() {
  int base = int(order) * 4;
  ivec2 at = ivec2(base % ${TEX_WIDTH}, base / ${TEX_WIDTH});
  vec4 t0 = texelFetch(splats, at, 0);
  vec4 t1 = texelFetch(splats, at + ivec2(1, 0), 0);
  vec4 t2 = texelFetch(splats, at + ivec2(2, 0), 0);
  vec4 t3 = texelFetch(splats, at + ivec2(3, 0), 0);
  vec4 view = modelViewMatrix * vec4(t0.xyz, 1.0);
  vec4 clip = projectionMatrix * view;
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0); // behind the camera: off the screen
  if (view.z >= 0.0 || clip.w <= 0.0) return;
  mat3 mv = mat3(modelViewMatrix);
  mat3 cov = mv * mat3(t1.x, t1.y, t1.z, t1.y, t1.w, t2.x, t1.z, t2.x, t2.y) * transpose(mv);
  // the perspective projection around this point, in pixels: the ellipse is J Σ Jᵀ
  float fx = projectionMatrix[0][0] * viewport.x * 0.5;
  float fy = projectionMatrix[1][1] * viewport.y * 0.5;
  float iz = -1.0 / view.z;
  vec3 ju = vec3(fx * iz, 0.0, fx * view.x * iz * iz);
  vec3 jv = vec3(0.0, fy * iz, fy * view.y * iz * iz);
  float a = dot(ju, cov * ju);
  float b = dot(ju, cov * jv);
  float d = dot(jv, cov * jv);
  float mid = (a + d) * 0.5;
  float r = sqrt(max((a - d) * (a - d) * 0.25 + b * b, 0.0));
  float large = mid + r;
  float small = max(mid - r, 0.0);
  if (large < 0.02) return; // far smaller than a pixel
  vec2 axis = abs(b) > 1e-9 ? normalize(vec2(b, large - a)) : (a >= d ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
  vec2 major = min(sqrt(2.0 * large), 1024.0) * axis;
  vec2 minor = min(sqrt(2.0 * small), 1024.0) * vec2(axis.y, -axis.x);
  quad = position.xy * 2.0;
  colour = vec4(t2.zw, t3.x, t0.w);
  vec2 ndc = clip.xy / clip.w + (quad.x * major + quad.y * minor) * 2.0 / viewport;
  gl_Position = vec4(ndc, clip.z / clip.w, 1.0);
}
`

const FRAGMENT = /* glsl */ `
precision highp float;
in vec2 quad;
in vec4 colour;
out vec4 fragColor;
void main() {
  float d = dot(quad, quad);
  if (d > 4.0) discard;
  float a = exp(-d) * colour.a;
  fragColor = vec4(colour.rgb * a, a);
}
`

export class SplatObject extends THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> {
  readonly isSplat = true
  readonly count: number
  /** A new order is in: the viewer draws once more. */
  onSorted?: () => void

  private readonly sorter: SplatSorter
  private readonly orderAttr: THREE.InstancedBufferAttribute
  private readonly worker: Worker
  private readonly viewportSize = new THREE.Vector4()
  private readonly viewMatrix = new THREE.Matrix4()
  private spare: Uint32Array | null
  private busy = false
  private sortedFor: [number, number, number, number] | null = null
  private wanted: [number, number, number, number] | null = null

  constructor(data: SplatData) {
    const geometry = new THREE.InstancedBufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3))
    geometry.setIndex([0, 1, 2, 0, 2, 3])
    const order = new Uint32Array(data.count)
    const orderAttr = new THREE.InstancedBufferAttribute(order, 1)
    orderAttr.setUsage(THREE.DynamicDrawUsage)
    geometry.setAttribute('order', orderAttr)
    geometry.instanceCount = data.count
    geometry.boundingBox = new THREE.Box3(new THREE.Vector3(...data.min), new THREE.Vector3(...data.max))
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere())

    const rows = Math.ceil((data.count * SPLAT_STRIDE) / 4 / TEX_WIDTH)
    const pixels = new Float32Array(TEX_WIDTH * rows * 4)
    pixels.set(data.texels)
    const texture = new THREE.DataTexture(pixels, TEX_WIDTH, rows, THREE.RGBAFormat, THREE.FloatType)
    texture.internalFormat = 'RGBA32F'
    texture.minFilter = THREE.NearestFilter
    texture.magFilter = THREE.NearestFilter
    texture.generateMipmaps = false
    texture.needsUpdate = true
    // on the GPU it isn't needed here any more (17 MB for 262 k Gaussians, 67 MB for a million)
    texture.onUpdate = () => {
      ;(texture.image as { data: unknown }).data = null
    }

    super(
      geometry,
      new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        uniforms: { splats: { value: texture }, viewport: { value: new THREE.Vector2(1, 1) } },
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
        // colours are premultiplied by the shader; splats were trained on display values, so nothing converts them
        blending: THREE.CustomBlending,
        blendEquation: THREE.AddEquation,
        blendSrc: THREE.OneFactor,
        blendDst: THREE.OneMinusSrcAlphaFactor,
        blendSrcAlpha: THREE.OneFactor,
        blendDstAlpha: THREE.OneMinusSrcAlphaFactor
      })
    )
    this.count = data.count
    this.sorter = new SplatSorter(data.positions)
    this.orderAttr = orderAttr
    this.spare = new Uint32Array(data.count)
    this.frustumCulled = false
    this.renderOrder = 1
    // not a mesh to the viewer's modes, stats and clean-up: it has no triangles to shade
    this.userData.stitchHelper = true
    this.raycast = () => {}

    this.worker = new Worker(new URL('./splat-sort.worker.ts', import.meta.url), { type: 'module', name: 'stitch-splat-sort' })
    this.worker.onmessage = (e: MessageEvent<{ order: Uint32Array }>): void => {
      this.orderAttr.array.set(e.data.order)
      this.orderAttr.needsUpdate = true
      this.spare = e.data.order
      this.busy = false
      this.onSorted?.()
      if (this.wanted && this.differs(this.wanted, this.sortedFor)) this.post(this.wanted)
    }
    this.worker.postMessage({ positions: data.positions })

    this.onBeforeRender = (renderer, _scene, camera) => {
      renderer.getCurrentViewport(this.viewportSize)
      ;(this.material.uniforms.viewport.value as THREE.Vector2).set(this.viewportSize.z, this.viewportSize.w)
      const row = this.zRow(camera)
      if (!this.sortedFor) this.sortNow(camera)
      else if (this.differs(row, this.sortedFor)) {
        this.wanted = row
        if (!this.busy) this.post(row)
      }
    }
  }

  /** The view matrix's z row: all the sort depends on. */
  private zRow(camera: THREE.Camera): [number, number, number, number] {
    const e = this.viewMatrix.multiplyMatrices(camera.matrixWorldInverse, this.matrixWorld).elements
    return [e[2], e[6], e[10], e[14]]
  }

  private differs(a: number[], b: number[] | null): boolean {
    if (!b) return true
    // the direction to a thousandth, the distance to a thousandth of the object's size
    return Math.abs(a[0] - b[0]) > 1e-3 || Math.abs(a[1] - b[1]) > 1e-3 || Math.abs(a[2] - b[2]) > 1e-3 || Math.abs(a[3] - b[3]) > 1e-3
  }

  private post(row: [number, number, number, number]): void {
    const order = this.spare
    if (!order) return
    this.spare = null
    this.busy = true
    this.sortedFor = row
    this.worker.postMessage({ a: row[0], b: row[1], c: row[2], order }, [order.buffer])
  }

  /** Sort for a view right now (the first frame, and a poster, which can't wait for the worker). */
  sortNow(camera: THREE.Camera): void {
    const row = this.zRow(camera)
    this.sorter.sort(row[0], row[1], row[2], this.orderAttr.array as Uint32Array)
    this.orderAttr.needsUpdate = true
    this.sortedFor = row
    this.wanted = row
  }

  dispose(): void {
    this.worker.terminate()
    ;(this.material.uniforms.splats.value as THREE.Texture).dispose()
    this.material.dispose()
    this.geometry.dispose()
  }
}
