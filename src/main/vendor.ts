import type { VendorId } from './types';

/** Read the vendor out of any page title, Redfish fingerprint or host label. */
export function detectVendor(text: string): VendorId | undefined {
  const s = text.toLowerCase();
  if (!s) return undefined;
  if (/xfusion|fusion\s*server|超聚变/.test(s)) return 'xfusion';
  if (/huawei|ibmc|华为/.test(s)) return 'huawei';
  if (/dell|idrac|poweredge|戴尔/.test(s)) return 'dell';
  if (/inspur|isbmc|浪潮|nf5280|ieit/.test(s)) return 'inspur';
  return undefined;
}
