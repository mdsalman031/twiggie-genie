import { useEffect, useState, type FormEvent } from "react";

const API_BASE = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

interface GroupDish {
  id: string;
  restaurant_id: string;
  name: string;
  price: number;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergen_information_status?: "provided" | "unknown";
}

interface GroupRestaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
}

interface GroupCart {
  id: string | null;
  restaurant: GroupRestaurant | null;
  items: Array<{
    dish: { id: string; name: string; price: number };
    quantity: number;
    notes: string | null;
    line_subtotal: number;
  }>;
  pricing: { subtotal: number; deliveryFee: number; tax: number; total: number } | null;
  eta_estimate_minutes: number | null;
}

interface GroupPayload {
  invite_id: string;
  expires_at: string;
  can_add_items: boolean;
  host_restrictions: {
    diet: string | null;
    allergen_count: number;
    city: string | null;
  };
  cart: GroupCart;
  menu: GroupDish[];
  open_restaurants: GroupRestaurant[];
}

export function GroupOrderView({ token }: { token: string }) {
  const [data, setData] = useState<GroupPayload | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [participantName, setParticipantName] = useState("");
  const [selectedRestaurantId, setSelectedRestaurantId] = useState("");
  const [restaurantMenu, setRestaurantMenu] = useState<GroupDish[]>([]);
  const [busyDishId, setBusyDishId] = useState<string | null>(null);

  async function loadGroup() {
    setError("");
    try {
      const response = await fetch(`${API_BASE}/api/group/${encodeURIComponent(token)}`);
      const body = await response.json().catch(() => undefined) as GroupPayload & { error?: { message?: string } };
      if (!response.ok) {
        throw new Error(body?.error?.message ?? "This group link is invalid or expired.");
      }
      setData(body);
      if (body.cart.restaurant) {
        setSelectedRestaurantId(body.cart.restaurant.id);
        setRestaurantMenu(body.menu);
      } else if (body.open_restaurants.length > 0 && !selectedRestaurantId) {
        setSelectedRestaurantId(body.open_restaurants[0]!.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load group order.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadGroup();
  }, [token]);

  async function addDish(dish: GroupDish, event?: FormEvent) {
    event?.preventDefault();
    const cleanName = participantName.trim();
    if (!cleanName) {
      setNotice("Enter your name first so the host knows who added this item.");
      return;
    }
    setBusyDishId(dish.id);
    setNotice("");
    try {
      const response = await fetch(`${API_BASE}/api/group/${encodeURIComponent(token)}/items`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          restaurant_id: dish.restaurant_id,
          dish_id: dish.id,
          quantity: 1,
          participant_name: cleanName,
        }),
      });
      const body = await response.json().catch(() => undefined) as { cart?: GroupCart; error?: { message?: string } };
      if (!response.ok || !body?.cart) {
        throw new Error(body?.error?.message ?? "Could not add that dish.");
      }
      setData((current) => current ? { ...current, cart: body.cart! } : current);
      setNotice(`Added ${dish.name} for ${cleanName}.`);
      await loadGroup();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not add that dish.");
    } finally {
      setBusyDishId(null);
    }
  }

  if (loading) {
    return (
      <main className="loading-screen" aria-live="polite">
        <div className="aura" aria-hidden="true"><i /><i /><i /><b /></div>
        <span className="loading-text">Opening shared group cart…</span>
      </main>
    );
  }

  if (error || !data) {
    return (
      <main className="auth-page">
        <div className="aura" aria-hidden="true"><i /><i /><i /><b /></div>
        <section className="auth-card">
          <div className="auth-card-head">
            <div className="brand-mark">tg</div>
            <p className="eyebrow">GROUP ORDER</p>
            <h1>Invite unavailable</h1>
            <p className="muted">{error || "This invite link is no longer active."}</p>
          </div>
          <a className="button button-primary full-width" href="/">Open Twiggy Genie</a>
        </section>
      </main>
    );
  }

  const dishes = data.cart.restaurant ? data.menu : restaurantMenu;

  return (
    <main className="app-shell">
      <div className="aura" aria-hidden="true"><i /><i /><i /><b /></div>
      <header className="topbar">
        <a className="wordmark" href="/" aria-label="Twiggy Genie home">
          <span className="brand-mark">tg</span>
          <span className="wordmark-text">Twiggy <b>Genie</b></span>
        </a>
        <div className="account-area">
          <span className="account-chip">Group invite · expires {new Date(data.expires_at).toLocaleTimeString()}</span>
          <button className="button button-quiet" type="button" onClick={() => void loadGroup()}>Refresh</button>
        </div>
      </header>

      <div className="workspace group-workspace">
        <section className="panel group-menu-panel">
          <div className="panel-heading">
            <div className="heading-copy">
              <p className="eyebrow"><span className="eyebrow-mark" aria-hidden="true">✦</span> SHARED GROUP ORDER</p>
              <h1>{data.cart.restaurant ? data.cart.restaurant.name : "Waiting for host to pick a restaurant"}</h1>
            </div>
          </div>

          <p className="muted">
            Add your dishes to the host&apos;s cart. The host&apos;s dietary
            {data.host_restrictions.diet ? ` (${data.host_restrictions.diet})` : ""}
            {data.host_restrictions.allergen_count > 0 ? ` and ${data.host_restrictions.allergen_count} allergen` : ""}
            {" "}rules are automatically enforced. Only the host can preview and place the order.
          </p>

          <label className="group-name-field">
            Your name
            <input
              type="text"
              maxLength={60}
              placeholder="e.g. Priya"
              value={participantName}
              onChange={(event) => setParticipantName(event.target.value)}
            />
          </label>

          {notice && <p className="inline-notice" role="status">{notice}</p>}

          {!data.cart.restaurant ? (
            <div className="empty-cart">
              <span aria-hidden="true">✦</span>
              <p>The host hasn&apos;t added the first dish yet.</p>
              <small>Ask them to add an item from one of these open spots, then hit Refresh:</small>
              <ul className="group-open-list">
                {data.open_restaurants.slice(0, 6).map((restaurant) => (
                  <li key={restaurant.id}>
                    <strong>{restaurant.name}</strong>
                    <span>{restaurant.cuisine} · {restaurant.city} · ★ {restaurant.rating}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <ul className="group-dish-list">
              {dishes.map((dish) => (
                <li key={dish.id}>
                  <div>
                    <strong>{dish.name}</strong>
                    <span>
                      ₹{dish.price} · {dish.veg_type}
                      {dish.jain_friendly ? " · Jain" : ""}
                      {dish.allergen_information_status === "unknown" ? " · allergen info unknown" : ""}
                    </span>
                  </div>
                  <button
                    className="button button-secondary"
                    type="button"
                    disabled={!data.can_add_items || busyDishId === dish.id}
                    onClick={() => void addDish(dish)}
                  >
                    {busyDishId === dish.id ? "Adding…" : "+ Add"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <aside className="rail rail-left">
          <section className="panel cart-panel">
            <div className="panel-subheading">
              <div>
                <p className="eyebrow">SHARED CART</p>
                <h2>Group total</h2>
              </div>
            </div>
            {data.cart.items.length === 0 ? (
              <div className="empty-cart">
                <span aria-hidden="true">▱</span>
                <p>No items yet</p>
              </div>
            ) : (
              <>
                <ul className="cart-items">
                  {data.cart.items.map((item) => (
                    <li key={item.dish.id}>
                      <div>
                        <strong>{item.dish.name}</strong>
                        <span>{item.quantity} × ₹{item.dish.price}</span>
                        {item.notes && <small className="group-note">{item.notes}</small>}
                      </div>
                      <b>₹{item.line_subtotal}</b>
                    </li>
                  ))}
                </ul>
                {data.cart.pricing && (
                  <div className="price-breakdown">
                    <span>Subtotal <b>₹{data.cart.pricing.subtotal}</b></span>
                    <span>Delivery <b>₹{data.cart.pricing.deliveryFee}</b></span>
                    <span>Tax <b>₹{data.cart.pricing.tax}</b></span>
                    <span className="total-line">Total <b>₹{data.cart.pricing.total}</b></span>
                  </div>
                )}
              </>
            )}
          </section>
        </aside>
      </div>
    </main>
  );
}
