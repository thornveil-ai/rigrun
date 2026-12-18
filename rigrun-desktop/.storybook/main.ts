import type { StorybookConfig } from '@storybook/react-vite';

const config: StorybookConfig = {
  stories: [
    '../stories/**/*.stories.@(js|jsx|mjs|ts|tsx)',
    // Deliberately kept although it currently matches nothing: beside its
    // component is the normal place to put a story, and a glob that is missing
    // is a story that silently never appears. Storybook warns on every start
    // that this pattern is empty, and that warning is the honest state.
    //
    // '../stories/**/*.mdx' was dropped: there are no authored MDX docs pages,
    // and the autodocs every story here asks for comes from addon-docs rather
    // than from an .mdx file. A glob matching nothing, with nothing planned for
    // it, is a config lying about what it collects.
    '../apps/desktop/src/**/*.stories.@(js|jsx|mjs|ts|tsx)',
  ],
  // Storybook 9 folded addon-essentials into core and split docs back out into
  // its own package. The tracked config still listed '@storybook/addon-essentials',
  // pinned at 8.6.14 against a 10.2.17 core, and the build died on
  // 'No matching export ... for import "Icons"' (SB_CORE-SERVER_0004). Every
  // story here carries tags: ['autodocs'], which is what needs addon-docs.
  addons: ['@storybook/addon-docs'],
  framework: {
    name: '@storybook/react-vite',
    options: {},
  },
  typescript: {
    reactDocgen: 'react-docgen-typescript',
  },
  viteFinal: async (config) => {
    // Resolve path aliases to match tsconfig
    config.resolve = config.resolve || {};
    config.resolve.alias = {
      ...config.resolve.alias,
      '@': new URL('../apps/desktop/src', import.meta.url).pathname,
      '@/lib/cn': new URL('../apps/desktop/src/lib/cn', import.meta.url).pathname,
    };
    return config;
  },
};

export default config;
