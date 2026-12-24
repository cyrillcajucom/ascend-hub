import type { SessionView, WentWrong } from "./room-types";

const MAX_TASK = 4000; // what the prompt box takes

// The task again, with what the owner wants to be different this time.
export function againDraft(task: string, hint: string): string {
  const more = hint.trim() ? `\n\nKeep in mind from the last try: ${hint.trim()}` : "";
  return `${task.slice(0, MAX_TASK - more.length)}${more}`;
}

// The files behind a problem, each with the task that wrote it.
export function behind(proof: Pick<WentWrong["proof"], "files">, plan: SessionView["plan"]): string[] {
  return proof.files.map(file => {
    const task = plan?.tasks.find(t => t.id === file.task);
    return task ? `${file.path}, from task ${task.id}, ${task.title}` : file.path;
  });
}
