// weather.js - Falling White Controller Buttons with Local Mouse Push, Scroll & Phone Tilt
(function () {
   if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
   const canvas = document.createElement("canvas");
canvas.id = "weather-canvas";
   canvas.style.position = "fixed";
   canvas.style.top = "0";
   canvas.style.left = "0";
   canvas.style.width = "100%";
   canvas.style.height = "100%";
   canvas.style.pointerEvents = "none";
   canvas.style.zIndex = "9999";
   document.body.appendChild(canvas);
   const ctx = canvas.getContext("2d");
   // --- TWEAKABLE SETTINGS ---
   const PARTICLE_COUNT = 40;
   const MOUSE_RADIUS = 120;     // Distance (in px) from cursor that affects buttons
   const MOUSE_FORCE = 0.6;      // How strongly the cursor pushes nearby buttons
   const SYMBOLS = ["A", "B", "X", "Y", "square", "circle", "cross", "triangle"];
   let width = (canvas.width = window.innerWidth);
   let height = (canvas.height = window.innerHeight);
   // Physics state
   let lastScrollY = window.scrollY;
   let scrollVelocity = 0;
   let tiltX = 0;
   const mouse = { x: null, y: null };
   window.addEventListener("resize", () => {
       width = canvas.width = window.innerWidth;
       height = canvas.height = window.innerHeight;
   });
   // 1. Mouse Position Listener (Desktop)
   window.addEventListener("mousemove", (e) => {
       mouse.x = e.clientX;
       mouse.y = e.clientY;
   }, { passive: true });
   window.addEventListener("mouseleave", () => {
       mouse.x = null;
       mouse.y = null;
   });
   // 2. Scroll Momentum Listener (Desktop & Mobile)
   window.addEventListener("scroll", () => {
       const currentScrollY = window.scrollY;
       const delta = currentScrollY - lastScrollY;
       lastScrollY = currentScrollY;
       scrollVelocity = Math.max(-18, Math.min(18, delta * 0.35));
   }, { passive: true });
   // 3. Gyroscope / Tilt Listener (Android)
   window.addEventListener("deviceorientation", (e) => {
       if (e.gamma !== null) {
           const clampedTilt = Math.max(-45, Math.min(45, e.gamma));
           tiltX = (clampedTilt / 45) * 2.5;
       }
   });
   function createParticle(startAtTop = false) {
       return {
           x: Math.random() * width,
           y: startAtTop ? -20 : Math.random() * height,
           size: Math.random() * 8 + 10,
           speedY: Math.random() * 0.8 + 0.4,
           speedX: (Math.random() - 0.5) * 0.4,
           vx: 0, // Extra horizontal velocity from mouse push
           vy: 0, // Extra vertical velocity from mouse push
           rotation: Math.random() * Math.PI * 2,
           rotationSpeed: (Math.random() - 0.5) * 0.015,
           opacity: Math.random() * 0.45 + 0.25,
           depth: Math.random() * 0.6 + 0.5,
           symbol: SYMBOLS[Math.floor(Math.random() * SYMBOLS.length)]
       };
   }
   const particles = Array.from({ length: PARTICLE_COUNT }, () => createParticle(false));
   function drawSymbol(p) {
       ctx.save();
       ctx.translate(p.x, p.y);
       ctx.rotate(p.rotation);
       ctx.strokeStyle = `rgba(255, 255, 255, ${p.opacity})`;
       ctx.fillStyle = `rgba(255, 255, 255, ${p.opacity})`;
       ctx.lineWidth = 1.8;
       ctx.lineCap = "round";
       ctx.lineJoin = "round";
       const r = p.size / 2;
       switch (p.symbol) {
           case "square":
               ctx.strokeRect(-r * 0.8, -r * 0.8, r * 1.6, r * 1.6);
               break;
           case "circle":
               ctx.beginPath();
               ctx.arc(0, 0, r * 0.85, 0, Math.PI * 2);
               ctx.stroke();
               break;
           case "cross":
               ctx.beginPath();
               ctx.moveTo(-r * 0.75, -r * 0.75);
               ctx.lineTo(r * 0.75, r * 0.75);
               ctx.moveTo(r * 0.75, -r * 0.75);
               ctx.lineTo(-r * 0.75, r * 0.75);
               ctx.stroke();
               break;
           case "triangle":
               ctx.beginPath();
               ctx.moveTo(0, -r * 0.9);
               ctx.lineTo(r * 0.9, r * 0.75);
               ctx.lineTo(-r * 0.9, r * 0.75);
               ctx.closePath();
               ctx.stroke();
               break;
           default:
               ctx.font = `bold ${p.size}px Arial, sans-serif`;
               ctx.textAlign = "center";
               ctx.textBaseline = "middle";
               ctx.fillText(p.symbol, 0, 0);
               break;
       }
       ctx.restore();
   }
   function animate() {
       ctx.clearRect(0, 0, width, height);
       for (let i = 0; i < particles.length; i++) {
           const p = particles[i];
           // Local mouse repulsion for nearby buttons only
           if (mouse.x !== null && mouse.y !== null) {
               const dx = p.x - mouse.x;
               const dy = p.y - mouse.y;
               const dist = Math.hypot(dx, dy);
               if (dist < MOUSE_RADIUS && dist > 0) {
                   const strength = (MOUSE_RADIUS - dist) / MOUSE_RADIUS;
                   p.vx += (dx / dist) * strength * MOUSE_FORCE;
                   p.vy += (dy / dist) * strength * MOUSE_FORCE;
                   p.rotation += strength * 0.06; // Extra spin when brushed
               }
           }
           // Apply normal drift + scroll + tilt + mouse push
           p.y += p.speedY - (scrollVelocity * p.depth) + p.vy;
           p.x += p.speedX + (tiltX * p.depth) + Math.sin(p.y * 0.01) * 0.25 + p.vx;
           p.rotation += p.rotationSpeed + (scrollVelocity * 0.003);
           // Smoothly slow down mouse push velocity so it settles naturally
           p.vx *= 0.92;
           p.vy *= 0.92;
           // Wrap seamlessly around all 4 edges
           if (p.y > height + 20) {
               p.y = -20;
               p.x = Math.random() * width;
           } else if (p.y < -25) {
               p.y = height + 20;
               p.x = Math.random() * width;
           }
           if (p.x > width + 20) {
               p.x = -20;
           } else if (p.x < -20) {
               p.x = width + 20;
           }
           drawSymbol(p);
       }
       // Dampen scroll momentum
       scrollVelocity *= 0.9;
       if (Math.abs(scrollVelocity) < 0.01) scrollVelocity = 0;
       requestAnimationFrame(animate);
   }
   animate();
})();
