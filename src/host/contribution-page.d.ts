/** JSON returned by the local Usage contributions route. */
export interface ContributionPage {
  scope: 'device' | 'account';
  rows: {
    hanaRef: string;
    devices: number;
    actions: Record<'install' | 'open' | 'use' | 'uninstall', number>;
  }[];
  next: string | null;
}
