import type { Meta, StoryObj } from '@storybook/react';
import { Input } from '../apps/desktop/src/components/ui/input';

const meta = {
  title: 'Primitives/Input',
  component: Input,
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
} satisfies Meta<typeof Input>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { placeholder: 'Type something...' } };
export const WithValue: Story = { args: { defaultValue: 'Hello world' } };
export const Disabled: Story = { args: { disabled: true, placeholder: 'Disabled input' } };
export const Password: Story = { args: { type: 'password', placeholder: 'Enter password' } };
