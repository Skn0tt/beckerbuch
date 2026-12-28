/**
 * Shopping-tile icons. Each icon is a separate SVG under
 * `/shop-icons/<id>.svg` so the browser fetches only the glyphs that
 * are actually on screen. Descriptions are embedded with the same
 * model as ingredient dedup; each list line gets the nearest icon
 * when that match is close enough, otherwise no icon.
 */
import { cosineSimilarity, embedTexts } from "./embeddings";

const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001";
/** Gemini runs hot; stay close to the dedup cutoff so a weak neighbour is dropped. */
const DEFAULT_ICON_THRESHOLD = 0.92;

export type ShopIcon = {
  id: string;
  descriptions: string[];
};

/**
 * Catalog drawn from the household recipe collection: garlic, carrots,
 * onions, tomatoes, tofu, potatoes, cheese, herbs, dairy, and a few
 * household staples.
 */
export const SHOP_ICONS: ShopIcon[] = [
  { id: "garlic", descriptions: ["Knoblauch", "Knoblauchzehe", "garlic"] },
  { id: "carrot", descriptions: ["Karotten", "Karotte", "Möhren", "carrot"] },
  { id: "onion", descriptions: ["Zwiebeln", "Zwiebel", "Speisezwiebeln", "rote Zwiebel", "Schalotten", "onion"] },
  { id: "tomato", descriptions: ["Tomaten", "Kirschtomaten", "Cherrytomaten", "Dosentomaten", "Tomatenmark", "tomato"] },
  { id: "potato", descriptions: ["Kartoffeln", "potato"] },
  { id: "pepper", descriptions: ["Paprika", "rote Paprika", "bell pepper"] },
  { id: "cucumber", descriptions: ["Gurke", "cucumber"] },
  { id: "zucchini", descriptions: ["Zucchini"] },
  { id: "eggplant", descriptions: ["Aubergine", "eggplant"] },
  { id: "broccoli", descriptions: ["Brokkoli", "broccoli"] },
  { id: "cauliflower", descriptions: ["Blumenkohl", "cauliflower"] },
  { id: "spinach", descriptions: ["Blattspinat", "Spinat", "spinach"] },
  { id: "cabbage", descriptions: ["Wirsing", "Grünkohl", "Spitzkohl", "cabbage", "kale"] },
  { id: "mushroom", descriptions: ["Champignons", "Pilze", "mushroom"] },
  { id: "peas", descriptions: ["Erbsen", "TK-Erbsen", "peas"] },
  { id: "beans", descriptions: ["Bohnen", "Kidneybohnen", "beans"] },
  { id: "corn", descriptions: ["Mais", "corn"] },
  { id: "avocado", descriptions: ["Avocado"] },
  { id: "chili", descriptions: ["Chilischoten", "Chiliflocken", "chili"] },
  { id: "ginger", descriptions: ["Ingwer", "ginger"] },
  { id: "lemon", descriptions: ["Zitrone", "Zitronensaft", "lemon"] },
  { id: "lime", descriptions: ["Limette", "Limetten", "lime"] },
  { id: "apple", descriptions: ["Apfel", "apple"] },
  { id: "banana", descriptions: ["Banane", "banana"] },
  { id: "herbs", descriptions: ["Petersilie", "Schnittlauch", "Koriander", "Basilikum", "Thymian", "herbs"] },
  { id: "tofu", descriptions: ["Tofu", "Räuchertofu", "Tempeh"] },
  { id: "cheese", descriptions: ["Parmesan", "Käse", "Mozzarella", "Feta", "Halloumi", "Hirtenkäse", "cheese"] },
  { id: "milk", descriptions: ["Milch", "Vollmilch", "milk"] },
  { id: "yogurt", descriptions: ["Joghurt", "Naturjoghurt", "saure Sahne", "Crème fraîche", "yogurt"] },
  { id: "butter", descriptions: ["Butter"] },
  { id: "egg", descriptions: ["Ei", "Eier", "egg"] },
  { id: "rice", descriptions: ["Reis", "Jasmin Reis", "rice"] },
  { id: "pasta", descriptions: ["Spaghetti", "Pasta", "Nudeln", "Gnocchi", "noodles"] },
  { id: "bread", descriptions: ["Brot", "bread"] },
  { id: "flour", descriptions: ["Mehl", "Weizenmehl", "flour"] },
  { id: "oil", descriptions: ["Olivenöl", "Sonnenblumenöl", "Sesamöl", "oil"] },
  { id: "sauce", descriptions: ["Sojasauce", "Soy sauce", "Senf", "Currypaste", "Misopaste", "sauce"] },
  { id: "coconut", descriptions: ["Kokosmilch", "coconut milk"] },
  { id: "chickpeas", descriptions: ["Kichererbsen", "chickpeas"] },
  { id: "lentils", descriptions: ["Linsen", "lentils"] },
  { id: "honey", descriptions: ["Honig", "Ahornsirup", "honey"] },
  { id: "nuts", descriptions: ["Walnüsse", "Haselnüsse", "Erdnussbutter", "nuts"] },
  { id: "salt", descriptions: ["Salz", "Pfeffer", "salt", "pepper"] },
  { id: "toilet-paper", descriptions: ["Toilettenpapier", "Klopapier", "toilet paper"] },
  { id: "soap", descriptions: ["Seife", "soap"] },
  { id: "detergent", descriptions: ["Waschmittel", "Spülmittel", "detergent"] },
];

const ICON_IDS = new Set(SHOP_ICONS.map((icon) => icon.id));

export function isShopIconId(value: string): boolean {
  return ICON_IDS.has(value);
}

/** Drop a leading amount and unit so "400 g spaghetti" matches pasta. */
export function shopIconQuery(displayText: string): string {
  const stripped = displayText
    .trim()
    .replace(
      /^[\d]+(?:[.,]\d+)?\s*(?:g|kg|mg|ml|cl|dl|l|el|tl|EL|TL|pcs|stück|zehe(?:n)?|bund)?\s+/i,
      "",
    )
    .trim();
  return stripped.length > 0 ? stripped : displayText.trim();
}

function iconThreshold(): number {
  const raw = process.env.SHOP_ICON_SIMILARITY_THRESHOLD;
  if (!raw) return DEFAULT_ICON_THRESHOLD;
  const value = Number(raw);
  return Number.isFinite(value) ? value : DEFAULT_ICON_THRESHOLD;
}

export async function matchShopIcons(
  displayTexts: string[],
): Promise<Map<string, string | null>> {
  const result = new Map<string, string | null>();
  const unique = [...new Set(displayTexts)];
  for (const text of unique) result.set(text, null);
  if (unique.length === 0) return result;

  const model = process.env.DEDUP_EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODEL;
  const queries = unique.map(shopIconQuery);
  const descriptions = SHOP_ICONS.flatMap((icon) => icon.descriptions);

  try {
    const vectors = await embedTexts(model, [...queries, ...descriptions]);
    const threshold = iconThreshold();
    for (let i = 0; i < unique.length; i++) {
      const queryVec = vectors.get(queries[i]);
      if (!queryVec) continue;
      let bestId: string | null = null;
      let bestScore = threshold;
      for (const icon of SHOP_ICONS) {
        for (const description of icon.descriptions) {
          const iconVec = vectors.get(description);
          if (!iconVec) continue;
          const score = cosineSimilarity(queryVec, iconVec);
          if (score >= bestScore) {
            bestScore = score;
            bestId = icon.id;
          }
        }
      }
      result.set(unique[i], bestId);
    }
  } catch (err) {
    console.warn("[shop-icons] embedding match failed:", err);
  }
  return result;
}
