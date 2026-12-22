import type { OverlayAction, OverlayCommand, Owner } from "./overlay.ts";

export type Draw = (cmd: OverlayCommand, owner?: Owner) => Promise<Owner>;

export type Control = {
  step(action: OverlayAction & { busy?: boolean }): Promise<Owner>;
  handoff(message: string | undefined): Promise<Owner>;
  poll(message: string | undefined): Promise<Owner>;
  owner(): Promise<Owner>;
};

export const TAKEN_BY_USER = "the user has taken control";

export function overlayControl(draw: Draw, read: () => Promise<Owner>): Control {
  // Drawing gives null when it fails; the user stays in control all the same.
  const drawOrRead = async (cmd: OverlayCommand) => (await draw(cmd)) ?? read();
  return {
    step: (action) => drawOrRead({ type: "action", ...action }),
    handoff: (message) => (message === undefined ? drawOrRead({ type: "show" }) : draw({ type: "handoff", message })),
    // A navigation wipes the page's memory of who is in control: claim it again for the user.
    poll: (message) => drawOrRead({ type: "claim", message }),
    owner: read,
  };
}

export function browserControl(
  send: (method: string, params: object) => Promise<{ owner: "agent" | "user" }>,
  targetId: () => string | undefined,
  draw: Draw,
): Control {
  const call = async (method: string, params: object = {}) => (await send(`OpenEyes.${method}`, { targetId: targetId(), ...params })).owner;
  return {
    async step(action) {
      const owner = await call("step", { label: action.label });
      if (owner === "agent") await draw({ type: "action", ...action }, owner);
      return owner;
    },
    async handoff(message) {
      const owner = message === undefined ? await call("owner") : await call("handoff", { message });
      if (owner === "agent") await draw({ type: "show" }, owner);
      return owner;
    },
    async poll() {
      const owner = await call("owner");
      if (owner === "agent") await draw({ type: "show" }, owner);
      return owner;
    },
    owner: () => call("owner"),
  };
}
