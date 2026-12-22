import type { ClaimTerm } from './matcher';

export interface ClaimOwner {
  id: number;
  name: string;
  term?: ClaimTerm;
}

export interface SharedStreamClaim {
  id: number;
  name: string;
  provider: string;
  providerGroup: string | null;
  owners: ClaimOwner[];
  acknowledgment?: { key: string; intentional: boolean };
}
