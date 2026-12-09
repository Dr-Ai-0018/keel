import { useEffect } from "react";
import { society, useSociety } from "../store/society";

export function App() {
  useEffect(() => {
    society.start();
    return () => society.stop();
  }, []);
  const connection = useSociety((s) => s.connection);
  const items = useSociety((s) => s.items);
  const lastSeq = useSociety((s) => s.lastSeq);

  return (
    <main className="grid h-full place-items-center text-ink-2">
      <p>
        {connection} · {items.size} 张卡片 · seq {lastSeq}
      </p>
    </main>
  );
}
