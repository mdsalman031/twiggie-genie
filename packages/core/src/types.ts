export type Diet = "veg" | "jain" | "eggetarian" | "nonveg";
export type VegType = "veg" | "egg" | "nonveg";

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  spice_level: number;
  allergens?: unknown;
  price: number;
  prep_minutes: number;
  rating: number;
  description?: string;
  available?: boolean;
}

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface UserPreferences {
  diet?: Diet;
  allergens?: readonly string[];
  city?: string;
  coordinates?: Coordinates;
}

export interface SearchFilters {
  city?: string;
  cuisine?: string;
  query?: string;
  diet?: Diet;
  vegOnly?: boolean;
  maxPrice?: number;
  minRating?: number;
  maxEtaMin?: number;
  includeClosed?: boolean;
  limit?: number;
  preferences?: UserPreferences;
}

export interface MenuFilters {
  maxPrice?: number;
  maxSpice?: number;
  query?: string;
  includeUnavailable?: boolean;
  diet?: Diet;
  profileDiet?: Diet;
  excludeAllergens?: readonly string[];
}

export interface CartLine {
  dish: Dish;
  quantity: number;
}

export interface PriceBreakdown {
  subtotal: number;
  deliveryFee: number;
  tax: number;
  total: number;
}
