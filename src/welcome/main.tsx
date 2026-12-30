/**
 * What a stranger sees at the invite-only copy's address: the front page and
 * How it works, and nothing else. It is built on its own, so the console's code
 * stays behind the sign-in. scripts/build-tester-welcome.ts checks that.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { HowItWorks, Landing } from "@/components/cockpit/PublicScreens";
import "@/index.css";

function Welcome() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const onMove = () => setPath(location.pathname);
    addEventListener("popstate", onMove);
    return () => removeEventListener("popstate", onMove);
  }, []);
  return path === "/how-it-works" ? <HowItWorks/> : <Landing/>;
}

createRoot(document.getElementById("root")!).render(<Welcome/>);
