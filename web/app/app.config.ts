export default defineAppConfig({
  docus: {
    colorMode: "dark",
    assistant: {
      mcpServer: "/mcp",
    },
  },
  assistant: {
    floatingInput: true,
    explainWithAi: true,
    shortcuts: {
      focusInput: "meta_i",
    },
    icons: {
      trigger: "i-lucide-sparkles",
      explain: "i-lucide-brain",
    },
    faqQuestions: [
      {
        category: "Getting Started",
        items: [
          "How do I install @riavzon/ai?",
          "What infrastructure is required?",
          "How do I configure @riavzon/ai?",
          "How do I start a streaming chat?",
        ],
      },
      {
        category: "Agents & Tools",
        items: [
          "How do I create an agent?",
          "How do I create a custom tool?",
          "How do I connect an MCP server?",
          "How does conversation compaction work?",
          "How do I get structured outputs?",
        ],
      },
      {
        category: "Runs & Workflows",
        items: [
          "How do I create a workflow?",
          "How do run leases and recovery work?",
          "How do I reattach to a run stream?",
          "How do I abort a running stream?",
          "How do workflow checkpoints work?",
        ],
      },
      {
        category: "RAG & Configuration",
        items: [
          "How do I ingest and search documents?",
          "How does adaptive RAG filtering work?",
          "What environment variables are available?",
          "When should I use Redis and PostgreSQL?",
        ],
      },
    ],
  },
  header: {
    title: "Riavzon AI",
    logo: {
      light: "/favicon.svg",
      dark: "/favicon.svg",
      alt: "Riavzon AI",
      favicon: "/favicon.ico",
    },
  },
  navigation: {
    sub: 'header',
  },
  github: {
    url: "https://github.com/Sergo706/ai",
    branch: "main",
    rootDir: "web",
  },

  socials: {
    site: "https://riavzon.com",
  },

  toc: {
    bottom: {
      title: "Elsewhere",
      links: [
        {
          icon: "i-lucide-globe",
          label: "riavzon.com",
          to: "https://riavzon.com",
          target: "_blank",
        },
        {
          icon: "i-simple-icons-github",
          label: "Source",
          to: "https://github.com/Sergo706/ai",
          target: "_blank",
        },
        {
          icon: "i-lucide-pen-line",
          label: "Writing",
          to: "https://riavzon.com/writing",
          target: "_blank",
        },
      ],
    },
  },

  ui: {
    colors: {
      primary: "neutral",
      neutral: "neutral",
    },

    contentNavigation: {
      defaultVariants: {
        highlight: true,
        color: "neutral",
        highlightColor: "neutral",
      },
    },
    contentToc: {
      defaultVariants: {
        highlight: true,
        color: "neutral",
        highlightColor: "neutral",
      },
    },
    pageHeader: {
      slots: {
        headline: "text-xs font-medium tracking-[0.14em] uppercase text-muted",
      },
    },
    pageHero: {
      slots: {
        description: "text-muted text-balance",
      },
    },
    prose: {
      h1: {
        slots: {
          base: "font-sans not-italic font-medium leading-[1.1] tracking-tight text-highlighted [&_code]:font-medium",
        },
      },
      h2: {
        slots: {
          base: "font-serif tracking-tight text-highlighted [&_code]:font-medium",
        },
      },
      h3: {
        slots: {
          base: "font-serif tracking-tight text-highlighted [&_code]:font-medium",
        },
      },
      h4: {
        slots: {
          base: "font-serif tracking-tight text-highlighted [&_code]:font-medium",
        },
      },
      a: {
        base: "text-highlighted font-medium border-b border-primary/35 hover:border-primary hover:text-primary [&>code]:border-primary/20 transition-colors",
      },
    },
  },
});
