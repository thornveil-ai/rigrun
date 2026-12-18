import type { Meta, StoryObj } from '@storybook/react';
import { ClassificationBanner } from '../apps/desktop/src/components/ui/classification-banner';

const meta = {
  title: 'Security/ClassificationBanner',
  component: ClassificationBanner,
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
} satisfies Meta<typeof ClassificationBanner>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Unclassified: Story = { args: { level: 'UNCLASSIFIED', position: 'top' } };
export const CUI: Story = { args: { level: 'CUI', position: 'top' } };
export const Classified: Story = { args: { level: 'CLASSIFIED', position: 'top' } };
export const BothPositions: Story = { args: { level: 'CUI', position: 'both', caveat: 'NOFORN' } };
