import { foreignHost, forwardFileFromRoom, forwardToRoom, projectPath, readCommand } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

const notFound = () => Response.json({ error: "NOT_FOUND" }, { status: 404 });

// The projects, what one can do now, or its page as one HTML file (?save=1 downloads it).
export function GET(request: Request) {
  const path = projectPath(request.url);
  const foreign = foreignHost(request);
  if (foreign) return foreign;
  if (!path || path.endsWith("/describe")) return notFound();
  if (!path.endsWith("/page")) return forwardToRoom(path, { timeoutMs: 15_000 });
  return forwardFileFromRoom(`${path}${new URL(request.url).searchParams.get("save") === "1" ? "?save=1" : ""}`);
}

// One line removed, fixed or merged after all, or a project described for the first time (that goes on in the room).
export async function POST(request: Request) {
  const command = await readCommand(request);
  if ("error" in command) return command.error;
  const path = projectPath(request.url);
  return path && path !== "/projects" && !path.endsWith("/page") ? forwardToRoom(path, { method: "POST", body: command.body, timeoutMs: 15_000 }) : notFound();
}
