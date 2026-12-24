// A new project's name from the first words of its task. Without Node-only imports: Hub's page uses it too.
export function projectName(text) {
  const words = String(text).toLowerCase().split(/\s+/).map(w => w.replace(/[^a-z0-9-]/g, '')).filter(Boolean).slice(0, 3);
  return words.join('-').replace(/^-+/, '').slice(0, 40) || 'task';
}
