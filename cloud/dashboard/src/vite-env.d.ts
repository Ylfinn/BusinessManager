/// <reference types="vite/client" />
declare module "scrypt-js" {
  export function scrypt(password: Uint8Array, salt: Uint8Array, N: number, r: number, p: number, dkLen: number, onProgress?: (progress: number) => void): Promise<Uint8Array>;
}
