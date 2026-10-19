// Vendored from Mesh2Motion (github.com/Mesh2Motion/mesh2motion-app @ 653a9698f, MIT © 2025 Scott Petrovic — see LICENSE-MIT.md).
// Changes for Stitch: import paths, and the per-vertex console logging / timers removed.
// Supported skeleton types
export enum SkeletonType {
  Fox = 'fox',
  Human = 'human',
  Bird = 'bird',
  Dragon = 'dragon',
  Kaiju = 'kaiju',
  Spider = 'spider',
  Snake = 'snake',
  Fish = 'fish',
  Horse = 'horse',
  Error = 'error',
  None = 'none'
}

// Hand skeleton variation types for human skeleton
export enum HandSkeletonType {
  AllFingers = 'all-fingers',
  ThumbAndIndex = 'thumb-and-index',
  SimplifiedHand = 'simplified-hand',
  SingleBone = 'single-bone'
}
