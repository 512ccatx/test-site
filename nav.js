document.addEventListener("DOMContentLoaded", function () {
    // 1. EDIT YOUR MENU HERE (Add, remove, or reorder pages in one place)
    const navItems = [
        { name: "Home", url: "index.html" },
        { name: "Services & Repairs", url: "services.html" },
        { name: "Core Exchange", url: "core-exchange.html" },
        { name: "Request Service", url: "request.html" },
        { name: "Articles", url: "articles.html" },
        { name: "Gallery", url: "gallery.html" },
        { name: "Warranty", url: "warranty.html" },
        { name: "Reviews", url: "reviews.html" },
        { name: "DIY / Parts", url: "diy-resources.html" },
        { name: "Contact Us", url: "contact.html" }
    ];

    // 2. Detect the current page (works with or without .html)
    const cleanPath = window.location.pathname
        .replace(/\/$/, "")       // Remove trailing slash if present
        .split("/")
        .pop()
        .replace(".html", "") || "index";

    // Build the <li> links
    const linksHTML = navItems.map(item => {
        const cleanItemUrl = item.url.replace(".html", "");
        const isActive = (cleanPath === cleanItemUrl) ? ' class="active"' : '';
        return `<li><a href="${item.url}"${isActive}>${item.name}</a></li>`;
    }).join("");

    // 3. Inject the header into the page
    const headerElement = document.getElementById("site-header");
    if (!headerElement) return;
    headerElement.innerHTML = `
        <div class="container">
            <a href="index.html" class="logo">
                <img src="images/logo.png" alt="512 Controller Clinic Logo">
            </a>
            <div class="menu-toggle" id="menuToggle" role="button" aria-label="Toggle navigation menu" aria-expanded="false" tabindex="0">&#9776;</div>
            <nav id="mainNav">
                <ul>
                    ${linksHTML}
                </ul>
            </nav>
        </div>
    `;

    // 4. Wire up the hamburger menu toggle & outside-click close
    const menuToggle = document.getElementById("menuToggle");
    const mainNav = document.getElementById("mainNav");

    function closeMenu() {
        mainNav.classList.remove("open");
        menuToggle.innerHTML = "&#9776;";
        menuToggle.setAttribute("aria-expanded", "false");
    }

    function toggleMenu() {
        const isOpen = mainNav.classList.toggle("open");
        menuToggle.innerHTML = isOpen ? "&#10005;" : "&#9776;";
        menuToggle.setAttribute("aria-expanded", String(isOpen));
    }

    menuToggle.addEventListener("click", toggleMenu);
    menuToggle.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggleMenu();
        }
    });

    mainNav.querySelectorAll("a").forEach(link => {
        link.addEventListener("click", closeMenu);
    });

    document.addEventListener("click", function (event) {
        if (
            mainNav.classList.contains("open") &&
            !mainNav.contains(event.target) &&
            !menuToggle.contains(event.target)
        ) {
            closeMenu();
        }
    });
});
