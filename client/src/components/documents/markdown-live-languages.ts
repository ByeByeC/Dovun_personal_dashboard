import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language';

export const codeLanguages = [
  ['plain', 'Text'],
  ['javascript', 'JavaScript'],
  ['typescript', 'TypeScript'],
  ['python', 'Python'],
  ['bash', 'Bash'],
  ['json', 'JSON'],
  ['sql', 'SQL'],
] as const;
const aliases: Record<string, string> = {
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  text: 'plain',
  plaintext: 'plain',
};
export function normalizeCodeLanguage(token: string) {
  const lower = token.toLowerCase();
  return Object.prototype.hasOwnProperty.call(aliases, lower) ? aliases[lower] : lower;
}
export const fenceLanguages = [
  LanguageDescription.of({
    name: 'JavaScript',
    alias: ['js', 'jsx'],
    load: async () => (await import('@codemirror/lang-javascript')).javascript(),
  }),
  LanguageDescription.of({
    name: 'TypeScript',
    alias: ['ts', 'tsx'],
    load: async () => (await import('@codemirror/lang-javascript')).javascript({ typescript: true }),
  }),
  LanguageDescription.of({
    name: 'Python',
    alias: ['py'],
    load: async () => (await import('@codemirror/lang-python')).python(),
  }),
  LanguageDescription.of({
    name: 'Bash',
    alias: ['sh', 'shell'],
    load: async () =>
      new LanguageSupport(StreamLanguage.define((await import('@codemirror/legacy-modes/mode/shell')).shell)),
  }),
  LanguageDescription.of({ name: 'JSON', load: async () => (await import('@codemirror/lang-json')).json() }),
  LanguageDescription.of({ name: 'SQL', load: async () => (await import('@codemirror/lang-sql')).sql() }),
];
