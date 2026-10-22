// A model in the viewer → a file: GLB / glTF (textures, rig and animations kept), OBJ, STL (geometry), USDZ (Apple AR).
import type * as THREE from 'three'
import type { ExportFormat } from '@shared/three-d'

export async function exportModel(root: THREE.Object3D, format: ExportFormat, clips: THREE.AnimationClip[] = []): Promise<Uint8Array> {
  root.updateMatrixWorld(true)
  if (format === 'glb' || format === 'gltf') {
    const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js')
    // trs: each node's translation / rotation / scale rather than a matrix — what other tools (Blender's importer is
    // fine either way; HY-Motion's retargeter reads only TRS) expect
    const res = await new GLTFExporter().parseAsync(root, { binary: format === 'glb', animations: clips, onlyVisible: true, maxTextureSize: 8192, trs: true })
    return res instanceof ArrayBuffer ? new Uint8Array(res) : new TextEncoder().encode(JSON.stringify(res))
  }
  if (format === 'obj') {
    const { OBJExporter } = await import('three/addons/exporters/OBJExporter.js')
    return new TextEncoder().encode(new OBJExporter().parse(root))
  }
  if (format === 'stl') {
    const { STLExporter } = await import('three/addons/exporters/STLExporter.js')
    const view = new STLExporter().parse(root, { binary: true }) as DataView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  const { USDZExporter } = await import('three/addons/exporters/USDZExporter.js')
  return new USDZExporter().parseAsync(root)
}
