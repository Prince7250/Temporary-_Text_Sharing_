/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      colors: {
        txtli: {
          canvas: '#f8fafc',
          ink: '#0b1f4d',
          muted: '#485b76',
          blue: '#1660ee',
          active: '#eaf2ff',
          border: '#dfe8f4',
        },
      },
    },
  },
  plugins: [],
};
