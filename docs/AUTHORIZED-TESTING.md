# Authorized testing only

The optional **pentest profile** (`packages/pentest.txt`) and the testing
features it enables — traffic capture, port mirroring, a test access point, and
a scoped VPN pivot — are provided for **legitimate, authorized security work
only**.

## Use them only when ALL of the following are true

- You **own** the network and systems involved, **or** you hold **explicit,
  written authorization** to test them (a signed engagement, a lab you control,
  or a program whose scope clearly covers the activity).
- Your activity stays **within the authorized scope** (hosts, networks, time
  window, techniques).
- You are prepared to **stop** on request and to tear the setup down afterwards.

## Do not

- Capture, mirror, or inspect traffic on networks you do not own or are not
  authorized to test.
- Stand up an access point that **imitates** someone else's SSID, or that
  induces third-party devices to associate.
- Use the VPN pivot to reach anything outside the engagement scope.
- Target people, or use any of this for mass or indiscriminate collection.

## Good practice

- Keep the test AP on a **separate, clearly-labeled SSID** in an **isolated
  zone**; never shadow a production network.
- Do analysis **off the router** — the router taps or mirrors, your workstation
  inspects.
- Scope the VPN pivot to the engagement subnet and **tear it down** when done.
- Log what you did and when; keep your authorization on hand.

Unauthorized interception or access may be a **criminal offence** in your
jurisdiction. If you are not certain you are authorized, you are not authorized.
