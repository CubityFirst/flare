import { Link } from "react-router";
import { Button } from "@/components/ui/button";

export function NotFoundPage() {
  return (
    <div className="flex flex-col items-center gap-4 py-24 text-center">
      <h1 className="text-2xl font-semibold">Page not found</h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        The link may be out of date. Check the address, or head back to your feed.
      </p>
      <Button asChild>
        <Link to="/">Back to your feed</Link>
      </Button>
    </div>
  );
}
