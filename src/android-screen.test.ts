import { describe, expect, it } from "vitest";
import { emailChoice, fieldText, hasInternet, inputField, screenNodes, whereIs } from "./android-screen.ts";

const node = ({ kind = "android.widget.TextView", text = "", label = "", bounds = "[0,0][100,50]", clickable = false }) =>
  `<node index="0" text="${text}" resource-id="" class="${kind}" content-desc="${label}" clickable="${clickable}" bounds="${bounds}" />`;

const shown = (...nodes: string[]) => screenNodes(`<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${nodes.join("")}</hierarchy>`);

const emailField = (text = "") => node({ kind: "android.widget.EditText", text, bounds: "[63,1624][1021,1742]", clickable: true });
const tab = (label: string) => node({ kind: "android.view.View", label, bounds: "[63,2133][257,2272]", clickable: true });
const at = (homeTab: string, ...nodes: string[]) => whereIs(shown(...nodes), homeTab);

describe("reading an app's screen from a UI Automator dump", () => {
  it("knows the login screen by its title and email field, titled with the app's name or without", () => {
    expect(at("Today", node({ text: "Log in to Ozees" }), emailField())).toBe("login");
    expect(at("Home", node({ text: "Log in" }), emailField())).toBe("login");
  });

  it("knows a login that asks how to sign in first by its email button, until the field it opens shows", () => {
    const byEmail = node({ kind: "android.widget.Button", text: "Continue with email", bounds: "[63,1781][1021,1900]", clickable: true });
    expect(at("Home", node({ text: "Log in" }), byEmail)).toBe("login-choice");
    expect(emailChoice(shown(node({ text: "Log in" }), byEmail))).toEqual({ x: 542, y: 1841 });
    expect(at("Home", node({ text: "Log in" }), byEmail, emailField())).toBe("login");
  });

  it("knows the code screen, and that a refused code is a refusal rather than still waiting", () => {
    expect(at("Home", node({ text: "Check your email" }), emailField())).toBe("code");
    expect(at("Home", node({ text: "Check your email" }), emailField(), node({ text: "That code did not work. Use the newest email, or open its link." }))).toBe("code-refused");
  });

  it("calls either shell's offline page unreachable", () => {
    expect(at("Today", node({ text: "Ozees could not reach ozees.app.&#10;Check the connection and try again." }))).toBe("unreachable");
    expect(at("Home", node({ text: "Mezzanine could not reach app.getmezzanine.com." }))).toBe("unreachable");
  });

  it("counts the app's home only with a greeting and the tab the app names, not a greeting alone", () => {
    expect(at("Today", node({ text: "Good evening, Jordan" }), tab("Today"))).toBe("home");
    expect(at("Home", node({ text: "Good morning, Erin" }), tab("Home"))).toBe("home");
    expect(at("Home", node({ text: "Good evening, Jordan" }), tab("Today"))).toBe("loading");
    expect(at("Home", node({ text: "Good evening, Jordan" }))).toBe("loading");
  });

  it("treats a screen still painting, with no field yet, as loading", () => {
    expect(at("Today", node({ text: "Log in to Ozees" }))).toBe("loading");
  });

  it("finds the middle of the first field laid out at a real size, and reads back what was typed into it", () => {
    const nodes = shown(node({ kind: "android.widget.EditText", bounds: "[0,0][0,0]" }), emailField("review.client@ozees.app"));
    expect(inputField(nodes)).toEqual({ x: 542, y: 1683 });
    expect(fieldText(nodes)).toBe("review.client@ozees.app");
  });
});

describe("whether the emulator is online", () => {
  const agent = (id: number, capabilities: string) => `  NetworkAgentInfo{network{${id}}  handle{432902426637}  nc{[ Transports: WIFI Capabilities: ${capabilities} ]}}`;

  it("waits through boot until the network in use has reached the internet", () => {
    expect(hasInternet("")).toBe(false);
    expect(hasInternet("Active default network: none")).toBe(false);
    expect(hasInternet(`Active default network: 100\n${agent(100, "INTERNET&TRUSTED")}`)).toBe(false);
    expect(hasInternet(`Active default network: 101\n${agent(100, "INTERNET&VALIDATED")}`)).toBe(false);
    expect(hasInternet(`Active default network: 100\n${agent(100, "INTERNET&TRUSTED&VALIDATED&FOREGROUND")}`)).toBe(true);
  });
});
