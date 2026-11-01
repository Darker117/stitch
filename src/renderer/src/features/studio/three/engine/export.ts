// A model in the viewer → a file: GLB / glTF (textures, rig and animations kept), OBJ, STL (geometry), USDZ (Apple AR).
import * as THREE from 'three'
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
  // USDZ materials are all lit, so an unlit model (a splat's mesh) goes out as a rough, non-metal one
  const unlit: [THREE.Mesh, THREE.Material | THREE.Material[]][] = []
  const lit = (m: THREE.Material): THREE.Material => {
    if (!(m as THREE.MeshBasicMaterial).isMeshBasicMaterial) return m
    const b = m as THREE.MeshBasicMaterial
    return new THREE.MeshStandardMaterial({ map: b.map, color: b.color, vertexColors: b.vertexColors, side: b.side, roughness: 1, metalness: 0 })
  }
  root.traverse((o) => {
    const mesh = o as THREE.Mesh
    if (!mesh.isMesh) return
    unlit.push([mesh, mesh.material])
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(lit) : lit(mesh.material)
  })
  try {
    return await new USDZExporter().parseAsync(root)
  } finally {
    for (const [mesh, material] of unlit) {
      for (const m of [mesh.material].flat()) if (![material].flat().includes(m)) m.dispose()
      mesh.material = material
    }
  }
}
