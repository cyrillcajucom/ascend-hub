import { deskPath, foreignHost, forwardFileFromRoom, forwardToRoom, readCommand } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

const notFound = () => Response.json({ error: "NOT_FOUND" }, { status: 404 });

// One path: its notes, chat and what it looks at. Or one file that the owner attached in its chat.
export function GET(request: Request) {
  const path = deskPath(request.url);
  const refused = foreignHost(request);
  if (refused || !path) return refused ?? notFound();
  return path.includes("/files/") ? forwardFileFromRoom(path) : forwardToRoom(path, { timeoutMs: 15_000 });
}

// A new path, a change to one, or a message in its chat. A chat answers later: the page asks for the path again.
export async function POST(request: Request) {
  const path = deskPath(request.url);
  // A message may carry 12 MB of files, base64-encoded.
  const command = await readCommand(request, path?.endsWith("/chat") ? 17 * 1024 * 1024 : undefined);
  if ("error" in command) return command.error;
  return path ? forwardToRoom(path, { method: "POST", body: command.body, timeoutMs: 15_000 }) : notFound();
}
