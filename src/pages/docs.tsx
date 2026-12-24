import { Link } from "react-router";
import { CodeBlock } from "@/components/copy-button";
import { PageHeader } from "@/components/page";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  USER_REQUESTS_PER_MINUTE,
  MAX_REPEATING_PER_APP,
  MAX_REPEATING_PER_RECIPIENT,
  MAX_REPEATING_PER_SENDER,
} from "@shared/limits";
import { BUILTIN_SOUNDS, PUSHOVER_SOUNDS } from "@shared/sounds";

const PARAMS: [string, string, string][] = [
  ["message", "string, required", "The body, up to 4096 characters."],
  ["title", "string", "Up to 250 characters. Defaults to the app name."],
  ["to", "string or string[]", 'Recipients: "me" (default), "group:<slug>", or "user:<email>" for someone you share a group with. Comma-separated strings work too. At most 20.'],
  ["priority", "-2 to 2", "-2 feed only, -1 quiet, 0 normal, 1 high (stays on screen), 2 urgent (repeats until acknowledged)."],
  ["sound", "string", "A built-in sound or one of your uploaded sounds, by slug."],
  ["url", "string", "An http or https link shown with the message, up to 1024 characters."],
  ["url_title", "string", "Text for the link, up to 100 characters."],
  ["html", "boolean", "Allow <b>, <i>, <u>, <a href> and <font color> in the message."],
  ["ttl", "seconds", "Remove the message from feeds after this long, up to a year."],
  ["retry", "seconds, ≥ 30", "Urgent only. How often to repeat. Default 60."],
  ["expire", "seconds, 30 to 10800", "Urgent only. When to stop repeating. Default 3600."],
  ["callback", "https URL", "Urgent only. Gets a POST when someone acknowledges the alert."],
];

/** Flare's sounds with the Pushover names that play them. */
const SOUND_NAMES = BUILTIN_SOUNDS.map(({ slug }): [string, string[]] => {
  const same = ["siren", "none"].includes(slug) ? [slug] : [];
  return [slug, [...same, ...Object.keys(PUSHOVER_SOUNDS).filter((name) => PUSHOVER_SOUNDS[name] === slug)]];
});

export function DocsPage() {
  const origin = window.location.origin;
  return (
    <>
      <PageHeader title="API docs" description="Send notifications from anything that can make an HTTP request." />
      <div className="space-y-8 text-sm [&_p]:wrap-anywhere">
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Authentication</h2>
          <p className="text-muted-foreground">
            Create an app on the{" "}
            <Link className="font-medium text-foreground underline underline-offset-4" to="/apps">
              Apps &amp; API keys
            </Link>{" "}
            page and use its key as a bearer token. You can also pass it
            as an <code>X-API-Key</code> header or a <code>token</code> field in the body. Keys in the URL (<code>?token=</code>) are
            refused, because URLs end up in logs, except on the Pushover-compatible <code>GET</code> endpoints, which have no other
            way to send one.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Send a message</h2>
          <p className="text-muted-foreground">
            <code>POST /api/v1/messages</code> accepts JSON, form-encoded or multipart bodies.
          </p>
          <Tabs defaultValue="curl">
            <TabsList>
              <TabsTrigger value="curl">curl</TabsTrigger>
              <TabsTrigger value="json">JSON</TabsTrigger>
              <TabsTrigger value="js">JavaScript</TabsTrigger>
              <TabsTrigger value="python">Python</TabsTrigger>
            </TabsList>
            <TabsContent value="curl">
              <CodeBlock
                code={`curl ${origin}/api/v1/messages \\
  -H "Authorization: Bearer $FLARE_KEY" \\
  -d title="Backup finished" \\
  -d message="Nightly backup completed in 4m 12s"`}
              />
            </TabsContent>
            <TabsContent value="json">
              <CodeBlock
                code={`curl ${origin}/api/v1/messages \\
  -H "Authorization: Bearer $FLARE_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{
    "title": "Disk almost full",
    "message": "/dev/sda1 is at 94%",
    "to": ["me", "group:ops"],
    "priority": 1,
    "sound": "klaxon",
    "url": "https://grafana.example.com/d/disk"
  }'`}
              />
            </TabsContent>
            <TabsContent value="js">
              <CodeBlock
                code={`await fetch("${origin}/api/v1/messages", {
  method: "POST",
  headers: {
    Authorization: \`Bearer \${process.env.FLARE_KEY}\`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ title: "Deploy", message: "v2.3.1 is live", to: "group:team" }),
});`}
              />
            </TabsContent>
            <TabsContent value="python">
              <CodeBlock
                code={`import os, requests

requests.post(
    "${origin}/api/v1/messages",
    headers={"Authorization": f"Bearer {os.environ['FLARE_KEY']}"},
    json={"title": "Job done", "message": "Training finished: loss 0.031"},
)`}
              />
            </TabsContent>
          </Tabs>
          <p className="text-muted-foreground">
            The response is <code>201</code> with <code>{`{ "id": "…", "recipients": 1 }`}</code>, plus a <code>receipt</code> for
            urgent messages. Errors return <code>{`{ "error": "…" }`}</code> with a 4xx status.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Parameters</h2>
          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Field</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Description</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {PARAMS.map(([field, type, desc]) => (
                  <TableRow key={field} className="*:align-top">
                    <TableCell className="font-mono text-xs">{field}</TableCell>
                    <TableCell className="text-xs whitespace-nowrap text-muted-foreground">{type}</TableCell>
                    <TableCell className="text-xs whitespace-normal">{desc}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Urgent alerts and receipts</h2>
          <p className="text-muted-foreground">
            Priority 2 messages repeat every <code>retry</code> seconds until any recipient acknowledges them or{" "}
            <code>expire</code> passes. The response includes a <code>receipt</code> ID you can poll or cancel.
          </p>
          <CodeBlock
            code={`# Send
curl ${origin}/api/v1/messages -H "Authorization: Bearer $FLARE_KEY" \\
  -d message="Server down" -d priority=2 -d retry=60 -d expire=1800 -d to=group:oncall

# Check status
curl ${origin}/api/v1/receipts/$RECEIPT -H "Authorization: Bearer $FLARE_KEY"

# Stop repeating
curl -X POST ${origin}/api/v1/receipts/$RECEIPT/cancel -H "Authorization: Bearer $FLARE_KEY"`}
          />
          <p className="text-muted-foreground">
            If you set <code>callback</code>, Flare POSTs <code>receipt</code>, <code>acknowledged=1</code>,{" "}
            <code>acknowledged_at</code> (Unix seconds) and <code>acknowledged_by</code> (the acknowledging user's Flare ID, not their email) to it, form-encoded.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Limits</h2>
          <p className="text-muted-foreground">
            Each account can send {USER_REQUESTS_PER_MINUTE} messages a minute, however many API keys it has. Past that, sends
            get a <code>429</code> until the minute is up. Checking and cancelling receipts don't count.
          </p>
          <p className="text-muted-foreground">
            A send request can be up to 64 KB, or 8 MB on the Pushover endpoint, where tools may attach an image (Flare ignores
            attachments). Larger ones get a <code>413</code>. Notifications show about the first 1500 characters of a long
            message, and the feed keeps all of it.
          </p>
          <p className="text-muted-foreground">
            Urgent alerts only repeat while there are fewer than {MAX_REPEATING_PER_APP} repeating alerts from the same app,{" "}
            {MAX_REPEATING_PER_SENDER} from you in total, and {MAX_REPEATING_PER_RECIPIENT} from you to any one recipient. Past
            that, a new urgent alert is still delivered and can be acknowledged, but it doesn't repeat, and the response
            includes a <code>warning</code> saying why. Acknowledging, cancelling or expiring an alert makes room for another.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Pushover-compatible endpoint</h2>
          <p className="text-muted-foreground">
            Tools that support Pushover (Home Assistant, Uptime Kuma, Healthchecks and others) can use Flare by pointing them at{" "}
            <code>{origin}/1/messages.json</code>. Use your Flare API key as the <em>application token</em>, and <code>me</code>,
            a group slug or an email as the <em>user key</em>.
          </p>
          <CodeBlock
            code={`curl ${origin}/1/messages.json \\
  --form-string "token=$FLARE_KEY" \\
  --form-string "user=me" \\
  --form-string "message=hello world"`}
          />
          <p className="text-muted-foreground">
            Receipts for urgent messages and the list of sounds work like Pushover's too:
          </p>
          <CodeBlock
            code={`# Check an urgent alert
curl "${origin}/1/receipts/$RECEIPT.json?token=$FLARE_KEY"

# Stop repeating
curl ${origin}/1/receipts/$RECEIPT/cancel.json -d token=$FLARE_KEY

# List Flare's built-in sounds
curl "${origin}/1/sounds.json?token=$FLARE_KEY"`}
          />
          <p className="text-muted-foreground">
            Pushover's sound names play the closest Flare sound, unless you've uploaded a sound with that name. On this endpoint,
            a sound Flare doesn't know plays the app's default sound instead of refusing the message.
          </p>
          <div className="rounded-xl border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Flare plays</TableHead>
                  <TableHead>For these Pushover sounds</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {SOUND_NAMES.map(([slug, names]) => (
                  <TableRow key={slug} className="*:align-top">
                    <TableCell className="font-mono text-xs">{slug}</TableCell>
                    <TableCell className="font-mono text-xs whitespace-normal">{names.join(", ")}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </section>
      </div>
    </>
  );
}
