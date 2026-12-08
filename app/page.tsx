import App from "./App";
import { storageReady } from "@/lib/storage";

// Read the environment per request, so changing the storage settings needs no rebuild.
export const dynamic = "force-dynamic";

export default function Page() {
  return <App storageReady={storageReady()} />;
}
