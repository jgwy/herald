declare module 'virtual:herald-plugins' {
  import type { ExtensionWeb } from './extensions';
  export const extensions: [string, ExtensionWeb][];
  export const harnesses: [string, ExtensionWeb][];
  export const channels: [string, ExtensionWeb][];
}
