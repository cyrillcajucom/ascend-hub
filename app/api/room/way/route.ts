import { forwardToRoom, readCommand } from "@/app/room/room-proxy";

export const dynamic = "force-dynamic";

// How to work on something: one short AI turn, so it may take a while.
export async function POST(request: Request) {
  const command = await readCommand(request);
  if ("error" in command) return command.error;
  return forwardToRoom("/way", { method: "POST", body: command.body, timeoutMs: 65_000 });
}
