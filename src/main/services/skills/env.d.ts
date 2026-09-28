// Vite's import.meta.glob, used to bundle the built-in skill folders as text (builtin.ts).
interface ImportMeta {
  glob<T = unknown>(pattern: string | string[], options?: { query?: string; import?: string; eager?: boolean }): Record<string, T>
}
