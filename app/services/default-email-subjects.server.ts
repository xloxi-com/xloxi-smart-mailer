/**
 * Default professional marketing subject lines.
 * flowKey is the stable Flow routing id written to xloxi.subject_id.
 * Shopify Messaging cannot use arbitrary Liquid in the subject field — each
 * flowKey maps to a separate Messaging campaign with this static subject.
 */
export const DEFAULT_EMAIL_SUBJECTS: Array<{
  flowKey: string;
  subjectLine: string;
  sortOrder: number;
}> = [
  { flowKey: "01", sortOrder: 1, subjectLine: "New arrivals picked just for you" },
  { flowKey: "02", sortOrder: 2, subjectLine: "Four pieces we think you'll love" },
  { flowKey: "03", sortOrder: 3, subjectLine: "Your next look starts here" },
  { flowKey: "04", sortOrder: 4, subjectLine: "Fresh styles from the collection" },
  { flowKey: "05", sortOrder: 5, subjectLine: "Tonight's edit: curated for you" },
  { flowKey: "06", sortOrder: 6, subjectLine: "Something new for your wardrobe" },
  { flowKey: "07", sortOrder: 7, subjectLine: "Handpicked styles waiting for you" },
  { flowKey: "08", sortOrder: 8, subjectLine: "Discover your next favorite piece" },
  { flowKey: "09", sortOrder: 9, subjectLine: "A soft reminder of what's new" },
  { flowKey: "10", sortOrder: 10, subjectLine: "Elevated essentials, selected for you" },
  { flowKey: "11", sortOrder: 11, subjectLine: "Your personal style update is here" },
  { flowKey: "12", sortOrder: 12, subjectLine: "Four finds worth opening for" },
  { flowKey: "13", sortOrder: 13, subjectLine: "Made to feel extraordinary" },
  { flowKey: "14", sortOrder: 14, subjectLine: "New for you — open when you're ready" },
  { flowKey: "15", sortOrder: 15, subjectLine: "A quiet luxury moment, just for you" },
  { flowKey: "16", sortOrder: 16, subjectLine: "Your curated selection is ready" },
  { flowKey: "17", sortOrder: 17, subjectLine: "Fresh picks to refresh your look" },
  { flowKey: "18", sortOrder: 18, subjectLine: "Because you deserve something beautiful" },
  { flowKey: "19", sortOrder: 19, subjectLine: "Inside: styles chosen with you in mind" },
  { flowKey: "20", sortOrder: 20, subjectLine: "Your exclusive product edit awaits" },
];
