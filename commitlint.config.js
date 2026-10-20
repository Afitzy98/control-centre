export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Agents write long, descriptive bodies; don't fail a commit over line length.
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};
