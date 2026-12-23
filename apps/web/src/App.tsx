import { useEffect, useRef, useState, type FormEvent } from "react";
import { startVoiceTranscript } from "./speech";

const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

interface ApiUser {
  id: string;
  email: string | null;
  isEvaluation?: boolean;
}

interface Profile {
  diet: string | null;
  allergens: string[];
  city: string | null;
  budget: number | null;
  address: string | null;
}

interface Price {
  subtotal: number;
  deliveryFee: number;
  tax: number;
  total: number;
}

interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
}

interface CartView {
  id: string | null;
  restaurant: Restaurant | null;
  items: Array<{
    dish: { id: string; name: string; price: number };
    quantity: number;
    notes: string | null;
    line_subtotal: number;
  }>;
  pricing: Price | null;
  eta_estimate_minutes: number | null;
  eta_is_estimate?: boolean;
}

interface OverBudget {
  source: string;
  limit: number;
  over_by: number;
}

interface Confirmation {
  confirmation_id: string;
  expires_at: string;
  delivery_address: string;
  payment_method: string;
  eta_estimate_minutes: number;
  requires_budget_ack: boolean;
  overages: OverBudget[];
  pricing: Price;
}

interface OrderView {
  id: string;
  status: string;
  total: number;
  address: string;
  events: Array<{ status: string; occurred_at: string }>;
}

interface Trace {
  id: string;
  kind: "tool-call" | "tool-result";
  name: string;
  data: unknown;
  isError?: boolean;
}

interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  traces: Trace[];
}

interface ConfirmationAction {
  action: "yes" | "no";
  confirmation_id: string;
  ack_over_budget?: boolean;
}

type CheckoutAddressMode = "saved" | "new";
type PaymentMethod = "cash" | "upi" | "card";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOrderView(value: unknown): value is OrderView {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.status === "string" &&
    typeof value.total === "number" &&
    typeof value.address === "string" &&
    Array.isArray(value.events);
}

function keepTerminalOrderStatus(current: OrderView | null, incoming: OrderView): OrderView {
  if (
    current?.id === incoming.id &&
    (current.status === "CANCELLED" || current.status === "DELIVERED") &&
    incoming.status !== current.status
  ) {
    return current;
  }
  return incoming;
}

function apiErrorMessage(value: unknown): string {
  if (isRecord(value) && isRecord(value.error) && typeof value.error.message === "string") {
    return value.error.message;
  }
  return "The request could not be completed.";
}

function isPaymentMethod(value: string): value is PaymentMethod {
  return value === "cash" || value === "upi" || value === "card";
}

async function requestApi<T>(
  path: string,
  token: string | null,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: "include",
  });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    throw new Error(apiErrorMessage(body));
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function App() {
  const [user, setUser] = useState<ApiUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [loading, setLoading] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [message, setMessage] = useState("");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [cart, setCart] = useState<CartView | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [checkoutAddressMode, setCheckoutAddressMode] = useState<CheckoutAddressMode>("new");
  const [checkoutAddress, setCheckoutAddress] = useState("");
  const [checkoutPaymentMethod, setCheckoutPaymentMethod] = useState<PaymentMethod>("cash");
  const [checkoutNotice, setCheckoutNotice] = useState("");
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [profileForm, setProfileForm] = useState({
    diet: "",
    allergens: "",
    city: "",
    budget: "",
    address: "",
  });
  const [profileNotice, setProfileNotice] = useState("");
  const [pendingConfirmation, setPendingConfirmation] = useState<Confirmation | null>(null);
  const [ackBudget, setAckBudget] = useState(false);
  const [activeOrder, setActiveOrder] = useState<OrderView | null>(null);
  const [orderNotice, setOrderNotice] = useState("");
  const [voiceListening, setVoiceListening] = useState(false);
  const [voiceNotice, setVoiceNotice] = useState("");
  const stopVoiceRef = useRef<(() => void) | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    void requestApi<{ user: ApiUser }>("/api/auth/me", null)
      .then(({ user: currentUser }) => {
        if (active) setUser(currentUser);
      })
      .catch(() => {
        if (active) setUser(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!user) return;
    let active = true;
    void Promise.all([
      requestApi<{ cart: CartView }>("/api/cart", token),
      requestApi<{ profile: Profile }>("/api/profile", token),
    ]).then(([cartResponse, profileResponse]) => {
      if (!active) return;
      setCart(cartResponse.cart);
      setProfile(profileResponse.profile);
      setCheckoutAddressMode(profileResponse.profile.address ? "saved" : "new");
      setProfileForm({
        diet: profileResponse.profile.diet ?? "",
        allergens: profileResponse.profile.allergens.join(", "),
        city: profileResponse.profile.city ?? "",
        budget: profileResponse.profile.budget?.toString() ?? "",
        address: profileResponse.profile.address ?? "",
      });
    }).catch((error: unknown) => {
      if (active) setProfileNotice(error instanceof Error ? error.message : "Could not load your profile.");
    });
    return () => { active = false; };
  }, [user, token]);

  useEffect(() => {
    messageEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  useEffect(() => {
    if (!activeOrder || !token) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${API_BASE}/api/orders/${activeOrder.id}/stream`, {
          headers: { authorization: `Bearer ${token}` },
          credentials: "include",
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error("Could not connect to order tracking.");
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith("data:"));
            if (dataLine) {
              const payload: unknown = JSON.parse(dataLine.slice(5).trim());
              if (isOrderView(payload)) {
                setActiveOrder((current) => keepTerminalOrderStatus(current, payload));
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setOrderNotice(error instanceof Error ? error.message : "Order tracking disconnected.");
        }
      }
    })();
    return () => controller.abort();
  }, [activeOrder?.id, token]);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthError("");
    try {
      const path = authMode === "signup" ? "/api/auth/signup" : "/api/auth/login";
      const response = await requestApi<{ user: ApiUser; token: string }>(path, null, {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      setToken(response.token);
      setUser(response.user);
      setPassword("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Sign-in failed.");
    }
  }

  async function signOut() {
    try {
      await requestApi("/api/auth/logout", token, { method: "POST" });
      setAuthError("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "The session could not be revoked.");
    }
    setToken(null);
    setUser(null);
    setMessages([]);
    setSessionId(null);
    setCart(null);
    setProfile(null);
    setPendingConfirmation(null);
    setCheckoutOpen(false);
    setCheckoutAddressMode("new");
    setCheckoutAddress("");
    setCheckoutNotice("");
    setActiveOrder(null);
  }

  function updateAssistant(id: string, update: (current: ChatMessage) => ChatMessage) {
    setMessages((current) => current.map((item) => item.id === id ? update(item) : item));
  }

  async function sendChat(
    text: string,
    confirmation?: ConfirmationAction,
  ) {
    if (sendingRef.current || !user) return;
    sendingRef.current = true;
    setSending(true);
    const userId = crypto.randomUUID();
    const assistantId = crypto.randomUUID();
    setMessages((current) => [
      ...current,
      { id: userId, role: "user", content: text, traces: [] },
      { id: assistantId, role: "assistant", content: "", traces: [] },
    ]);

    try {
      const response = await fetch(`${API_BASE}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        credentials: "include",
        body: JSON.stringify({
          message: text,
          ...(sessionId ? { session_id: sessionId } : {}),
          ...(confirmation ? { confirmation } : {}),
        }),
      });
      if (!response.ok || !response.body) {
        const body: unknown = await response.json().catch(() => undefined);
        throw new Error(apiErrorMessage(body));
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamDone = false;
      while (!streamDone) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const lines = frame.split(/\r?\n/);
          const eventName = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
          const data = lines.filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim()).join("\n");
          if (eventName && data) {
            const payload: unknown = JSON.parse(data);
            if (eventName === "text-delta" && isRecord(payload) && typeof payload.text === "string") {
              updateAssistant(assistantId, (current) => ({ ...current, content: current.content + payload.text }));
            } else if (eventName === "tool-call" || eventName === "tool-result") {
              if (
                eventName === "tool-result" &&
                isRecord(payload) &&
                payload.name === "cancel_order" &&
                payload.is_error === false &&
                isOrderView(payload.result)
              ) {
                const cancelledOrder = payload.result;
                setActiveOrder((current) =>
                  keepTerminalOrderStatus(current, cancelledOrder),
                );
              }
              const name = isRecord(payload) && typeof payload.name === "string" ? payload.name : "tool";
              const trace: Trace = {
                id: crypto.randomUUID(),
                kind: eventName,
                name,
                data: payload,
                ...(isRecord(payload) && typeof payload.is_error === "boolean" ? { isError: payload.is_error } : {}),
              };
              updateAssistant(assistantId, (current) => ({ ...current, traces: [...current.traces, trace] }));
            } else if (eventName === "cart-update" && isRecord(payload) && isRecord(payload.cart)) {
              const updatedCart = payload.cart as unknown as CartView;
              setCart(updatedCart);
              if (updatedCart.items.length === 0) setCheckoutOpen(false);
              setPendingConfirmation(null);
            } else if (eventName === "confirmation-required") {
              setPendingConfirmation(payload as unknown as Confirmation);
              setAckBudget(false);
            } else if (eventName === "order-created" && isRecord(payload)) {
              setActiveOrder(payload as unknown as OrderView);
              setCart((currentCart) => currentCart
                ? {
                    ...currentCart,
                    restaurant: null,
                    items: [],
                    pricing: null,
                    eta_estimate_minutes: null,
                  }
                : currentCart);
              setPendingConfirmation(null);
              setCheckoutOpen(false);
              setOrderNotice("");
            } else if (eventName === "done" && isRecord(payload) && typeof payload.session_id === "string") {
              setSessionId(payload.session_id);
              streamDone = true;
            } else if (eventName === "error") {
              const failure = apiErrorMessage(payload);
              updateAssistant(assistantId, (current) => ({
                ...current,
                content: current.content ? `${current.content}\n${failure}` : failure,
              }));
              streamDone = true;
            }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error.message : "Chat request failed.";
      updateAssistant(assistantId, (current) => ({
        ...current,
        content: current.content ? `${current.content}\n${failure}` : failure,
      }));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const submitted = message.trim();
    if (!submitted || sendingRef.current) return;
    setMessage("");
    void sendChat(submitted);
  }

  function handleCheckoutPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const address = checkoutAddressMode === "saved"
      ? profile?.address?.trim()
      : checkoutAddress.trim();
    if (!address) {
      setCheckoutNotice("Choose a saved address or enter a delivery address.");
      return;
    }
    setCheckoutNotice("");
    void sendChat(
      `Please preview my current cart for delivery to ${address}. Use ${checkoutPaymentMethod} as the payment method. Do not place the order yet.`,
    );
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setProfileNotice("");
    const budget = profileForm.budget.trim() ? Number(profileForm.budget) : null;
    if (budget !== null && (!Number.isFinite(budget) || budget < 0)) {
      setProfileNotice("Budget must be a non-negative number.");
      return;
    }
    try {
      const response = await requestApi<{ profile: Profile }>("/api/profile", token, {
        method: "PATCH",
        body: JSON.stringify({
          diet: profileForm.diet || null,
          allergens: profileForm.allergens.split(",").map((allergen) => allergen.trim()).filter(Boolean),
          city: profileForm.city || null,
          budget,
          address: profileForm.address || null,
        }),
      });
      setProfile(response.profile);
      setCheckoutAddressMode(response.profile.address ? "saved" : "new");
      setPendingConfirmation(null);
      setProfileNotice("Preferences saved. Any pending order confirmation was cleared.");
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : "Could not save preferences.");
    }
  }

  async function clearCart() {
    try {
      const response = await requestApi<{ cart: CartView }>("/api/cart", token, { method: "DELETE" });
      setCart(response.cart);
      setCheckoutOpen(false);
      setPendingConfirmation(null);
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : "Could not clear the cart.");
    }
  }

  async function removeCartItem(dishId: string) {
    try {
      const response = await requestApi<{ cart: CartView }>(`/api/cart/items/${dishId}`, token, { method: "DELETE" });
      setCart(response.cart);
      if (response.cart.items.length === 0) setCheckoutOpen(false);
      setPendingConfirmation(null);
    } catch (error) {
      setProfileNotice(error instanceof Error ? error.message : "Could not remove that dish.");
    }
  }

  function toggleVoice() {
    setVoiceNotice("");
    if (voiceListening) {
      stopVoiceRef.current?.();
      stopVoiceRef.current = null;
      setVoiceListening(false);
      return;
    }
    const stop = startVoiceTranscript(
      (transcript) => setMessage((current) => `${current}${current ? " " : ""}${transcript}`),
      () => {
        setVoiceListening(false);
        stopVoiceRef.current = null;
      },
      () => {
        setVoiceListening(false);
        setVoiceNotice("Voice input failed. You can type your request instead.");
      },
    );
    if (!stop) {
      setVoiceNotice("Voice input isn't supported by this browser. You can type your request instead.");
      return;
    }
    stopVoiceRef.current = stop;
    setVoiceListening(true);
  }

  if (loading) {
    return <main className="loading-screen" aria-live="polite"><div className="aura" aria-hidden="true"><i /><i /><i /><b /></div><span className="loading-text">Loading Twiggy Genie…</span></main>;
  }

  if (!user) {
    return (
      <main className="auth-page"><div className="aura" aria-hidden="true"><i /><i /><i /><b /></div>
        <form className="auth-card" onSubmit={(event) => void submitAuth(event)}>
          <div className="brand-mark">tg</div>
          <p className="eyebrow">YOUR FOOD, YOUR WAY</p>
          <h1>{authMode === "login" ? "Welcome back" : "Create your account"}</h1>
          <p className="muted">Discover a meal, make it yours, and confirm only when you're ready.</p>
          <label>
            Email
            <input autoComplete="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
          <label>
            Password
            <input
              autoComplete={authMode === "login" ? "current-password" : "new-password"}
              type="password"
              minLength={12}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
            {authMode === "signup" && <small>Use at least 12 characters.</small>}
          </label>
          {authError && <p className="form-error" role="alert">{authError}</p>}
          <button className="button button-primary full-width" type="submit">
            {authMode === "login" ? "Sign in" : "Create account"}
          </button>
          <button className="text-button full-width" type="button" onClick={() => setAuthMode(authMode === "login" ? "signup" : "login")}>
            {authMode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
          </button>
        </form>
      </main>
    );
  }

  return (
    <main className="app-shell"><div className="aura" aria-hidden="true"><i /><i /><i /><b /></div>
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Twiggy Genie home">
          <span className="brand-mark">tg</span>
          <span>Twiggy <b>Genie</b></span>
        </a>
        <div className="account-area">
          <span className="account-email">{user.email ?? "Evaluation account"}</span>
          <button className="button button-quiet" onClick={() => void signOut()}>Sign out</button>
        </div>
      </header>

      <div className="workspace">
        <section className="chat-panel panel">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">ORDERING ASSISTANT</p>
              <h1>What sounds good?</h1>
            </div>
            <span className="status-pill"><i /> Ready when you are</span>
          </div>

          <div className="chat-scroll" aria-live="polite" aria-label="Conversation">
            {messages.length === 0 && (
              <div className="welcome-card">
                <span className="welcome-icon">✳</span>
                <h2>Tell me what you're craving.</h2>
                <p>Try “Find spicy vegetarian food in Bengaluru under ₹300.” I’ll check the menu and your preferences before adding anything.</p>
                <div className="suggestion-row">
                  <button type="button" onClick={() => setMessage("Find me a Jain lunch in Mumbai.")}>Jain lunch</button>
                  <button type="button" onClick={() => setMessage("Show quick vegetarian options.")}>Quick veg options</button>
                </div>
              </div>
            )}
            {messages.map((item) => (
              <article className={`message message-${item.role}`} key={item.id}>
                <div className="message-avatar">{item.role === "assistant" ? "tg" : "You"}</div>
                <div className="message-body">
                  {item.content && <p className="message-text">{item.content}</p>}
                  {item.role === "assistant" && item.traces.length > 0 && (
                    <details className="tool-trace">
                      <summary>Tool activity · {item.traces.length} events</summary>
                      <ol>
                        {item.traces.map((trace) => (
                          <li className={trace.isError ? "trace-error" : ""} key={trace.id}>
                            <strong>{trace.kind === "tool-call" ? "Calling" : "Result"}: {trace.name}</strong>
                            <pre>{JSON.stringify(trace.data, null, 2)}</pre>
                          </li>
                        ))}
                      </ol>
                    </details>
                  )}
                  {item.role === "assistant" && !item.content && sending && <span className="typing-indicator">Thinking…</span>}
                </div>
              </article>
            ))}
            <div ref={messageEndRef} />
          </div>

          {cart && cart.items.length > 0 && !pendingConfirmation && !checkoutOpen && (
            <button
              className="button button-primary checkout-open-button"
              type="button"
              onClick={() => {
                setCheckoutNotice("");
                setCheckoutOpen(true);
              }}
            >
              Proceed to checkout
            </button>
          )}

          {cart && cart.items.length > 0 && !pendingConfirmation && checkoutOpen && (
            <form className="checkout-form" onSubmit={handleCheckoutPreview}>
              <div className="checkout-heading">
                <p className="eyebrow">READY TO CHECK OUT?</p>
                <h2>Delivery details</h2>
              </div>
              <fieldset className="checkout-address-options">
                <legend>Delivery address</legend>
                <label className={`checkout-choice ${checkoutAddressMode === "saved" ? "is-selected" : ""} ${profile?.address ? "" : "is-disabled"}`}>
                  <input
                    type="radio"
                    name="checkout-address-mode"
                    value="saved"
                    checked={checkoutAddressMode === "saved"}
                    disabled={!profile?.address}
                    onChange={() => setCheckoutAddressMode("saved")}
                  />
                  <span>
                    <strong>Use saved preference address</strong>
                    <small>{profile?.address || "No saved address yet"}</small>
                  </span>
                </label>
                <label className={`checkout-choice ${checkoutAddressMode === "new" ? "is-selected" : ""}`}>
                  <input
                    type="radio"
                    name="checkout-address-mode"
                    value="new"
                    checked={checkoutAddressMode === "new"}
                    onChange={() => setCheckoutAddressMode("new")}
                  />
                  <span>
                    <strong>Enter a new address</strong>
                    <small>Use a different delivery location for this order.</small>
                  </span>
                </label>
              </fieldset>
              {checkoutAddressMode === "new" && (
                <label className="checkout-field">
                  New delivery address
                  <textarea
                    rows={2}
                    maxLength={500}
                    required
                    value={checkoutAddress}
                    onChange={(event) => setCheckoutAddress(event.target.value)}
                    placeholder="House/flat, street, area, city"
                  />
                </label>
              )}
              <label className="checkout-field">
                Payment method
                <select
                  value={checkoutPaymentMethod}
                  onChange={(event) => {
                    if (isPaymentMethod(event.target.value)) {
                      setCheckoutPaymentMethod(event.target.value);
                    }
                  }}
                >
                  <option value="cash">Cash</option>
                  <option value="upi">UPI</option>
                  <option value="card">Card</option>
                </select>
              </label>
              {checkoutNotice && <p className="inline-notice" role="status">{checkoutNotice}</p>}
              <div className="checkout-actions">
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={() => setCheckoutOpen(false)}
                  disabled={sending}
                >
                  Not now
                </button>
                <button className="button button-primary" type="submit" disabled={sending}>
                  {sending ? "Preparing preview…" : "Preview order"}
                </button>
              </div>
            </form>
          )}

          {pendingConfirmation && (
            <section className="confirmation-card" aria-labelledby="confirm-title">
              <div className="confirmation-heading">
                <span className="confirmation-icon">!</span>
                <div>
                  <p className="eyebrow">REVIEW BEFORE ORDERING</p>
                  <h2 id="confirm-title">Confirm this order?</h2>
                </div>
              </div>
              <div className="confirmation-details">
                <span>Subtotal <b>₹{pendingConfirmation.pricing.subtotal}</b></span>
                <span>Delivery <b>₹{pendingConfirmation.pricing.deliveryFee}</b></span>
                <span>Tax <b>₹{pendingConfirmation.pricing.tax}</b></span>
                <span className="total-line">Total <b>₹{pendingConfirmation.pricing.total}</b></span>
                <span>Deliver to <b>{pendingConfirmation.delivery_address}</b></span>
                <span>Payment method <b>{pendingConfirmation.payment_method.toUpperCase()}</b></span>
                <span>ETA estimate <b>{pendingConfirmation.eta_estimate_minutes} min</b></span>
              </div>
              {pendingConfirmation.requires_budget_ack && (
                <div className="budget-warning" role="alert">
                  <strong>This total is over a budget limit.</strong>
                  <ul>
                    {pendingConfirmation.overages.map((overage) => (
                      <li key={overage.source}>
                        {overage.source.replaceAll("_", " ")}: ₹{overage.over_by} over (limit ₹{overage.limit})
                      </li>
                    ))}
                  </ul>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={ackBudget} onChange={(event) => setAckBudget(event.target.checked)} />
                    I understand the overage and still want to continue.
                  </label>
                </div>
              )}
              <div className="confirmation-actions">
                <button
                  className="button button-primary"
                  disabled={sending || (pendingConfirmation.requires_budget_ack && !ackBudget)}
                  onClick={() => void sendChat("I confirm this order.", {
                    action: "yes",
                    confirmation_id: pendingConfirmation.confirmation_id,
                    ack_over_budget: ackBudget,
                  })}
                >
                  Yes, place this order
                </button>
                <button
                  className="button button-secondary"
                  disabled={sending}
                  onClick={() => {
                    const current = pendingConfirmation;
                    if (!current) return;
                    setPendingConfirmation(null);
                    void sendChat("No, cancel this confirmation.", {
                      action: "no",
                      confirmation_id: current.confirmation_id,
                    });
                  }}
                >
                  No, not now
                </button>
              </div>
            </section>
          )}

          <form className="composer" onSubmit={handleSend}>
            <label className="sr-only" htmlFor="chat-message">Message Twiggy Genie</label>
            <textarea
              id="chat-message"
              rows={2}
              placeholder="Ask for a dish, cuisine, or dietary option…"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              disabled={sending}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="composer-actions">
              <div className="voice-area">
                <button className={`voice-button ${voiceListening ? "is-listening" : ""}`} type="button" onClick={toggleVoice} disabled={sending}>
                  {voiceListening ? "Stop voice" : "Use voice"}
                </button>
                <span className="voice-note">Hindi / Hinglish transcript is editable</span>
              </div>
              <button className="button button-primary send-button" type="submit" disabled={sending || !message.trim()}>
                {sending ? "Working…" : "Send"}
              </button>
            </div>
            {voiceNotice && <p className="inline-notice" role="status">{voiceNotice}</p>}
          </form>
        </section>

        <aside className="side-column">
          <section className="panel cart-panel">
            <div className="panel-subheading">
              <div>
                <p className="eyebrow">YOUR ORDER</p>
                <h2>Cart</h2>
              </div>
              {cart && cart.items.length > 0 && <button className="text-button danger-text" onClick={() => void clearCart()}>Clear</button>}
            </div>
            {!cart || cart.items.length === 0 ? (
              <div className="empty-cart">
                <span aria-hidden="true">▱</span>
                <p>Your cart is empty</p>
                <small>Ask Genie to find something delicious.</small>
              </div>
            ) : (
              <>
                {cart.restaurant && (
                  <div className="restaurant-chip">
                    <strong>{cart.restaurant.name}</strong>
                    <span>{cart.restaurant.cuisine} · {cart.restaurant.city}</span>
                  </div>
                )}
                <ul className="cart-items">
                  {cart.items.map((item) => (
                    <li key={item.dish.id}>
                      <div>
                        <strong>{item.dish.name}</strong>
                        <span>{item.quantity} × ₹{item.dish.price}</span>
                      </div>
                      <div className="cart-item-actions">
                        <b>₹{item.line_subtotal}</b>
                        <button className="icon-button" aria-label={`Remove ${item.dish.name}`} onClick={() => void removeCartItem(item.dish.id)}>×</button>
                      </div>
                    </li>
                  ))}
                </ul>
                {cart.pricing && (
                  <div className="price-breakdown">
                    <span>Subtotal <b>₹{cart.pricing.subtotal}</b></span>
                    <span>Delivery <b>₹{cart.pricing.deliveryFee}</b></span>
                    <span>Tax <b>₹{cart.pricing.tax}</b></span>
                    <span className="total-line">Total <b>₹{cart.pricing.total}</b></span>
                  </div>
                )}
                {cart.eta_estimate_minutes !== null && (
                  <p className="estimate-note">About {cart.eta_estimate_minutes} min · estimate, not guaranteed</p>
                )}
                <p className="checkout-note">Ordering always requires a preview and your explicit confirmation.</p>
              </>
            )}
          </section>

          <section className="panel profile-panel">
            <details>
              <summary>
                <span>
                  <p className="eyebrow">PERSONALIZE</p>
                  <strong>Food preferences</strong>
                  <small className="profile-summary">
                    {profile?.diet || profile?.city
                      ? [profile.diet, profile.city].filter(Boolean).join(" · ")
                      : "Set your diet, allergens, and budget"}
                  </small>
                </span>
                <span aria-hidden="true">⌄</span>
              </summary>
              <form className="profile-form" onSubmit={(event) => void saveProfile(event)}>
                <label>
                  Diet
                  <select value={profileForm.diet} onChange={(event) => setProfileForm({ ...profileForm, diet: event.target.value })}>
                    <option value="">No preference</option>
                    <option value="veg">Vegetarian</option>
                    <option value="jain">Jain</option>
                    <option value="eggetarian">Eggetarian</option>
                    <option value="nonveg">Non-vegetarian</option>
                  </select>
                </label>
                <label>
                  Allergens to avoid
                  <input value={profileForm.allergens} onChange={(event) => setProfileForm({ ...profileForm, allergens: event.target.value })} placeholder="e.g. peanut, dairy" />
                </label>
                <label>
                  City
                  <select value={profileForm.city} onChange={(event) => setProfileForm({ ...profileForm, city: event.target.value })}>
                    <option value="">Choose a city</option>
                    {["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"].map((city) => <option key={city}>{city}</option>)}
                  </select>
                </label>
                <label>
                  Budget (₹)
                  <input type="number" min="0" step="0.01" value={profileForm.budget} onChange={(event) => setProfileForm({ ...profileForm, budget: event.target.value })} />
                </label>
                <label>
                  Delivery address
                  <textarea rows={2} value={profileForm.address} onChange={(event) => setProfileForm({ ...profileForm, address: event.target.value })} />
                </label>
                {profileNotice && <p className="inline-notice" role="status">{profileNotice}</p>}
                <button className="button button-secondary full-width" type="submit">Save preferences</button>
              </form>
            </details>
          </section>

          {activeOrder && (
            <section className="panel order-panel" aria-live="polite">
              <p className="eyebrow">LIVE ORDER TRACKER</p>
              <div className="order-title">
                <h2>Order status</h2>
                <span className="status-pill">{activeOrder.status.replaceAll("_", " ")}</span>
              </div>
              <p className="order-id">#{activeOrder.id.slice(0, 8)} · ₹{activeOrder.total}</p>
              <ol className="order-events">
                {activeOrder.events.map((event, index) => (
                  <li key={`${event.status}-${index}`} className={event.status === activeOrder.status ? "event-current" : ""}>
                    <span className="event-dot" />
                    <span>{event.status.replaceAll("_", " ")}</span>
                    <time>{new Date(event.occurred_at).toLocaleTimeString()}</time>
                  </li>
                ))}
              </ol>
              {orderNotice && <p className="inline-notice" role="status">{orderNotice}</p>}
            </section>
          )}
        </aside>
      </div>
    </main>
  );
}

export default App;