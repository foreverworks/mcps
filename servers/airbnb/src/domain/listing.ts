import { fail, notFound } from "./errors.js";
import { at, list, num, operation, type PageData, plainText, text, ugc } from "./page.js";

/**
 * A listing page (/rooms/<id>) as read from its StaysPdpSections data. The
 * page's section list (`presentation.stayProductDetailPage.sections`) is
 * mostly placeholders the browser fills in later; the content itself sits on
 * `node`, the listing, and `node.pdpPresentation`. That is why readers of the
 * section list find empty house rules and descriptions.
 */
export type Listing = {
  readonly id: string;
  readonly title: string | undefined;
  readonly summary: string | undefined;
  readonly property_type: string | undefined;
  readonly space_type: string | undefined;
  readonly capacity: number | undefined;
  readonly overview: readonly string[];
  readonly rating: number | undefined;
  readonly review_count: number | undefined;
  readonly category_ratings: readonly { readonly category: string; readonly rating: number }[];
  readonly guest_favorite: boolean;
  readonly host:
    | {
        readonly name: string | undefined;
        readonly superhost: boolean;
        readonly verified: boolean;
        readonly years_hosting: number | undefined;
        readonly review_count: number | undefined;
        readonly rating: number | undefined;
        readonly response_rate: string | undefined;
        readonly response_time: string | undefined;
        readonly business: boolean;
      }
    | undefined;
  readonly location: {
    readonly area: string | undefined;
    readonly country_code: string | undefined;
    readonly latitude: number | undefined;
    readonly longitude: number | undefined;
    readonly exact: boolean | undefined;
  };
  readonly description: string | undefined;
  readonly highlights: readonly { readonly headline: string; readonly detail: string | undefined }[];
  readonly amenities: { readonly available: readonly AmenityGroup[]; readonly not_offered: readonly string[] };
  readonly house_rules: readonly RuleGroup[];
  readonly safety_and_property: readonly RuleGroup[];
  readonly pets: { readonly max: number | undefined } | undefined;
};

export type AmenityGroup = { readonly group: string; readonly items: readonly string[] };
export type RuleGroup = { readonly group: string; readonly items: readonly { readonly rule: string; readonly detail: string | undefined }[] };

const yes = (value: unknown): boolean => value === true;

const amenitiesOf = (amenities: unknown): Listing["amenities"] => {
  const available: AmenityGroup[] = [];
  const notOffered: string[] = [];
  for (const group of list(at(amenities, "seeAllAmenitiesGroups"))) {
    const name = text(at(group, "title")) ?? "Other";
    const items: string[] = [];
    for (const amenity of list(at(group, "amenities"))) {
      const title = text(at(amenity, "title"));
      if (title === undefined) continue;
      if (at(amenity, "available") === false) notOffered.push(title);
      else items.push(title);
    }
    if (items.length > 0) available.push({ group: name, items });
  }
  return { available, not_offered: notOffered };
};

const detailOf = (description: unknown): string | undefined => text(at(description, "text")) ?? ugc(at(description, "content")) ?? text(description);

const rulesOf = (section: unknown): readonly RuleGroup[] =>
  list(at(section, "groupItems")).flatMap((group) => {
    const items = list(at(group, "items")).flatMap((item) => {
      const rule = text(at(item, "title"));
      return rule === undefined ? [] : [{ rule, detail: detailOf(at(item, "description")) }];
    });
    return items.length === 0 ? [] : [{ group: text(at(group, "title")) ?? "Rules", items }];
  });

const hostOf = (hostInfo: unknown, hostType: string | undefined): Listing["host"] => {
  const passport = at(hostInfo, "passportData");
  if (passport === undefined || passport === null) return undefined;
  const years = num(at(passport, "timeAsHost", "years"));
  return {
    name: text(at(passport, "name")),
    superhost: yes(at(passport, "isSuperhost")),
    verified: yes(at(passport, "isVerified")),
    years_hosting: years,
    review_count: num(at(passport, "ratingCount")),
    rating: num(at(passport, "ratingAverage")),
    response_rate: text(at(hostInfo, "responseRateText")),
    response_time: text(at(hostInfo, "responseTimeText")),
    business: hostType === "BUSINESS",
  };
};

const countOf = (value: unknown): number | undefined => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return undefined;
};

/** The listing a page shows; not_found when the page carries no listing (taken down, or never existed). */
export const parseListing = (data: PageData, id: string): Listing => {
  const node = at(operation(data, "StaysPdpSections"), "node");
  if (node === undefined || node === null) return fail(notFound(`Airbnb shows no listing ${id}`));
  const pdp = at(node, "pdpPresentation");
  const ratings = at(node, "listingRatingStats");
  const descriptionHtml = ugc(at(pdp, "descriptions", "longDescriptionHtml"));
  const capacity = num(at(node, "personCapacity")) ?? num(at(pdp, "personCapacity"));
  const maxPets = num(at(node, "petPolicy", "maxPetCount"));
  return {
    id,
    title: ugc(at(pdp, "title", "content")) ?? ugc(at(node, "description", "name")),
    summary: text(at(pdp, "overview", "title")),
    property_type: text(at(node, "propertyType")),
    space_type: text(at(node, "spaceType")),
    capacity,
    overview: list(at(pdp, "overview", "items")).flatMap((item) => text(item) ?? []),
    rating: num(at(ratings, "overallRatingStats", "ratingAverage")),
    review_count: countOf(at(ratings, "overallRatingStats", "ratingCount")),
    category_ratings: list(at(ratings, "categoryRatingStats")).flatMap((c) => {
      const category = text(at(c, "categoryTypeA")) ?? text(at(c, "categoryType"));
      const rating = num(at(c, "value", "ratingAverage"));
      return category === undefined || rating === undefined ? [] : [{ category: category.toLowerCase(), rating }];
    }),
    guest_favorite: yes(at(pdp, "quality", "isGuestFavorite")),
    host: hostOf(at(pdp, "hostInfo"), text(at(pdp, "businessDetails", "hostType"))),
    location: {
      area: text(at(pdp, "location", "subtitle")) ?? text(at(pdp, "location", "locationName")) ?? text(at(pdp, "localizedLocation")),
      country_code: text(at(node, "location", "countryCode")),
      latitude: num(at(node, "location", "coordinate", "latitude")) ?? num(at(pdp, "location", "latitude")),
      longitude: num(at(node, "location", "coordinate", "longitude")) ?? num(at(pdp, "location", "longitude")),
      exact: typeof at(pdp, "location", "isExactLocation") === "boolean" ? yes(at(pdp, "location", "isExactLocation")) : undefined,
    },
    description: descriptionHtml === undefined ? undefined : plainText(descriptionHtml),
    highlights: list(at(pdp, "highlights")).flatMap((h) => {
      const headline = text(at(h, "headline", "localizedContent")) ?? text(at(h, "title"));
      return headline === undefined ? [] : [{ headline, detail: text(at(h, "body", "localizedContent")) ?? text(at(h, "subtitle")) }];
    }),
    amenities: amenitiesOf(at(pdp, "amenities")),
    house_rules: rulesOf(at(pdp, "rules")),
    safety_and_property: rulesOf(at(pdp, "safetyAndProperty")),
    pets: maxPets === undefined ? undefined : { max: maxPets },
  };
};
