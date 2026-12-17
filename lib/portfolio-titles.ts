/**
 * Display titles for portfolio pieces whose Cloudinary file name only says the
 * garment ("POLO - CHINESE COLLAR", "BATCH"). Each title is the team, event or
 * organisation name printed on the piece itself, read from the image; nothing is
 * invented and no personal names are used. Pieces not listed keep the title
 * derived from their file name. Keyed by Cloudinary public ID.
 */
export const PORTFOLIO_TITLES: Readonly<Record<string, string>> = {
  // was "BATCH"
  "BATCH_1994_ggnoqw": "Alumni Homecoming Batch 1994",
  // was "POLO - CHINESE COLLAR"
  "34280d23-2898-4bc8-8043-5d46660c2352-Photoroom_zyxlf2": "Market Task Force",
  // was "POLO - CHINESE COLLAR"
  "3b7cec57-b6a2-4082-be4e-4184c713b246-Photoroom_v5amne": "Apprise Supermart",
  // was "T-SHIRT V-NECK - ROUND NECK"
  "4c507efc-e9dc-4a0c-92c8-f9f55c969ea3-Photoroom_d120ek": "Lifeline International Health Institute",
  // was "POLO - CHINESE COLLAR"
  "5f8cc3df-b363-48c7-9454-36c9ecaed068-Photoroom_dzbsdh": "Apprise Supermart",
  // was "BATCH"
  "BATCH_1996_zod666": "Batch 1996",
  // was "BATCH"
  "BATCH_1998_whhvpy": "Batch 1998 Alumni Homecoming",
  // was "BATCH"
  "BATCH_2005_j2ayc5": "Batch 2005 Alumni Homecoming",
};
