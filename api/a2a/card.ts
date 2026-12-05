// Satchel's public A2A Agent Card. vercel.json serves it at /.well-known/agent-card.json.
import { handleAgentCard } from "../../src/a2a/card.js";

export const GET = (req: Request) => handleAgentCard(req, process.env.SATCHEL_URL);
export const HEAD = GET;
