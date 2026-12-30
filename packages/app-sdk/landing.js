// Change only this slug to start. Serve these three files beside the SDK's dist/ directory.
import { connect, memberEntryLabel } from "./dist/browser.js";

const community = "YOUR-SLUG";
const title = document.querySelector("h1");
const offers = document.querySelector("#offers");
const message = document.querySelector("[role=status]");
const actions = document.querySelector("#actions");

function action(label, run, secondary = false) {
  const button = document.createElement("button");
  button.textContent = label;
  if (secondary) button.className = "secondary";
  button.onclick = async () => {
    for (const control of document.querySelectorAll("button")) control.disabled = true;
    try {
      await run();
    } catch (error) {
      unavailable(error?.code === "plan_unavailable"
        ? "Membership options have changed. Check again before continuing."
        : "Couldn’t continue. Allow session storage and try again in this tab.");
    }
  };
  return button;
}

function unavailable(text) {
  offers.replaceChildren();
  message.textContent = text;
  actions.replaceChildren(action("Check again", () => location.reload()));
}

async function start() {
  if (community === "YOUR-SLUG") {
    message.textContent = "Set the community slug in landing.js and register this site in PolyNet.";
    return;
  }
  const app = connect({ community, scopes: ["member:read"] });
  const state = await app.ready();
  if (state.status === "unconfigured") return unavailable("This site isn’t connected to PolyNet yet.");
  if (state.status === "error") {
    if (!state.config) return unavailable("Couldn’t connect. Check the site address and network, then try again.");
    message.textContent = "We couldn’t verify your membership. If you paid, sign in again with the same email. Don’t pay again.";
    actions.append(action("Sign in again", () => app.signIn()));
    return;
  }
  title.textContent = document.title = state.config.community.name;
  const { admission } = state.config;
  if (state.status === "member") {
    // Use state.me.access.grants for any feature that requires a specific right.
    message.textContent = state.me.user.name ? "Welcome, " + state.me.user.name + "." : "You’re a member.";
    const link = document.createElement("a");
    link.textContent = "Open community";
    link.href = admission.join_url + "/home";
    actions.append(link);
    if (admission.selling) {
      const settings = document.createElement("a");
      settings.className = "secondary";
      settings.textContent = "Manage plan";
      settings.href = admission.join_url + "/settings";
      actions.append(settings);
    }
    actions.append(action("Sign out", async () => { await app.signOut(); location.reload(); }, true));
    return;
  }
  const signIn = () => app.signIn();
  if (state.status === "denied") {
    message.textContent = "You canceled. If you already paid, sign in to continue.";
    actions.append(action("Sign in", signIn));
    if (admission.selling) actions.append(action("View plans", () => location.reload(), true));
    return;
  }
  if (admission.selling) {
    for (const offer of admission.plans) {
      const row = document.createElement("div");
      row.className = "offer";
      const description = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = offer.title;
      const rate = document.createElement("small");
      rate.textContent = offer.price + (offer.billing_period === "annual" ? " per year" : " per month");
      description.append(name, rate);
      const choose = action("View plan", () => app.join({ plan: offer.key, billingPeriod: offer.billing_period }));
      choose.setAttribute("aria-label", "View " + offer.title + ", " + rate.textContent);
      row.append(description, choose);
      offers.append(row);
    }
  }
  if (admission.entry === "paid") {
    // For an externally billed community, the merchant supplies its own purchase button.
    message.textContent = "Already paid? Sign in with the email you used to buy.";
    actions.append(action("Sign in", signIn, admission.selling));
  } else {
    message.textContent = admission.entry === "open" ? "Free membership is available." : "The host reviews membership requests.";
    actions.append(action(memberEntryLabel(admission), signIn));
  }
}

window.addEventListener("pageshow", event => { if (event.persisted) location.reload(); });
start().catch(() => unavailable("Couldn’t connect to PolyNet. Check your connection and try again."));
