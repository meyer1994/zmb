import * as THREE from 'three';

export const BUILDING_PALETTE = ['#d4be96', '#c7b189', '#dfcba5', '#bda77f', '#e0c99c', '#cdbb9d'];
export const LAND_PALETTE = {
  grass: '#adbf8b',
  park: '#9eb47b',
  wood: '#81986d',
  pitch: '#c0bd8d',
};
export const ROAD_PALETTE = {
  motorway: '#d5ad75',
  primary: '#e4c38d',
  secondary: '#ead7b1',
  local: '#f0e5cf',
  path: '#d7c5a0',
  bridge: '#ddc292',
};

const makeFlatMaterial = (color: string) => new THREE.MeshBasicMaterial({
  color,
  side: THREE.DoubleSide,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
});
const makeFlatVertexMaterial = () => new THREE.MeshBasicMaterial({
  color: '#ffffff',
  vertexColors: true,
  side: THREE.DoubleSide,
  depthTest: false,
  depthWrite: false,
  toneMapped: false,
});

export const materials = {
  flat: {
    ground: makeFlatMaterial('#aab88c'),
    land: makeFlatVertexMaterial(),
    water: makeFlatMaterial('#82b5bd'),
    building: makeFlatVertexMaterial(),
    road: makeFlatVertexMaterial(),
  },
  ground: new THREE.MeshStandardMaterial({ color: '#aab88c', roughness: 1, flatShading: true }),
  land: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 1, flatShading: true }),
  water: new THREE.MeshStandardMaterial({ color: '#82b5bd', roughness: 0.88, flatShading: true }),
  building: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.94, flatShading: true }),
  road: new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 1, flatShading: true, side: THREE.DoubleSide }),
};
