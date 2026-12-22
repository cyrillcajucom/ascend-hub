import { deskPath, foreignHost, forwardToRoom, readCommand } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

const notFound = () => Response.json({ error: "NOT_FOUND" }, { status: 404 });

// One path: its notes, chat and what it looks at.
export function GET(request: Request) {
  const path = deskPath(request.url);
  return foreignHost(request) ?? (path ? forwardToRoom(path, { timeoutMs: 15_000 }) : notFound());
}

// A new path, a change to one, or a message in its chat. A chat answers later: the page asks for the path again.
export async function POST(request: Request) {
  const command = await readCommand(request);
  if ("error" in command) return command.error;
  const path = deskPath(request.url);
  return path ? forwardToRoom(path, { method: "POST", body: command.body, timeoutMs: 15_000 }) : notFound();
}
