import * as React from "react";
import { createRoot } from "react-dom/client";
import "../../index.css";
import { Card, HoldButton } from "./index";
function Fixture() {
  const [count, setCount] = React.useState(0);
  const [disabled, setDisabled] = React.useState(false);
  const [amount, setAmount] = React.useState(1);
  return <><Card className="p-4">Card</Card><HoldButton duration={200} disabled={disabled} variant="danger" onComplete={() => setCount(n => n + amount)}>按住</HoldButton>
    <output>{count}</output><button onClick={() => setDisabled(true)}>disable</button>
    <button onClick={() => setAmount(10)}>update callback</button></>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
