export type Mode = 'claude' | 'limit' | 'instinct'

declare module 'claude-code' {
  interface PluginState {
    'instinct-switch': { mode: Mode }
  }
}
